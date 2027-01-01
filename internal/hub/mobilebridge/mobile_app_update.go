package mobilebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/updater"
	"github.com/66Ronghua99/Hydra/internal/version"
)

const (
	defaultGitHubAPIBase      = "https://api.github.com"
	defaultGitHubDownloadBase = "https://github.com"
	mobileUpdateFetchTimeout  = 15 * time.Second
	mobileUpdateCacheTTL      = 5 * time.Minute
	maxMobileUpdateBodyBytes  = 1 << 20 // 1 MiB
	maxMobileUpdateRedirects  = 5
	expectedAndroidAPKAsset   = "hydra-android.apk"
	mobileBuildsAssetName     = "mobile-builds.json"
)

var (
	sha256LowerHexRe = regexp.MustCompile(`^[0-9a-f]{64}$`)
	releaseTagRe     = regexp.MustCompile(`^[A-Za-z0-9._+-]{1,64}$`)

	errMobileUpdateNotFound    = errors.New("mobile update metadata not found")
	errMobileUpdateRateLimited = errors.New("github api rate limited")
)

// MobileAppUpdateStatus is returned by GET /api/mobile/app-update on mobile-local.
type MobileAppUpdateStatus struct {
	Available       bool   `json:"available"`
	Channel         string `json:"channel"`
	CurrentVersion  string `json:"current_version"`
	CurrentCommit   string `json:"current_commit,omitempty"`
	CurrentChannel  string `json:"current_channel"`
	TargetVersion   string `json:"target_version,omitempty"`
	TargetCommit    string `json:"target_commit,omitempty"`
	BuiltAt         string `json:"built_at,omitempty"`
	UpdateAvailable bool   `json:"update_available"`
	DownloadURL     string `json:"download_url,omitempty"`
	SHA256          string `json:"sha256,omitempty"`
	SizeBytes       int64  `json:"size_bytes,omitempty"`
	ReleaseURL      string `json:"release_url,omitempty"`
	SigningMode     string `json:"signing_mode,omitempty"`
}

type mobileBuildsDocument struct {
	SchemaVersion int `json:"schema_version"`
	Platforms     struct {
		Android *mobileAndroidBuildEntry `json:"android"`
	} `json:"platforms"`
}

type mobileAndroidBuildEntry struct {
	Version     string `json:"version"`
	Commit      string `json:"commit"`
	SHA256      string `json:"sha256"`
	Asset       string `json:"asset"`
	SigningMode string `json:"signing_mode"`
	BuiltAt     string `json:"built_at"`
}

type ghReleaseDocument struct {
	TagName string           `json:"tag_name"`
	HTMLURL string           `json:"html_url"`
	Assets  []ghReleaseAsset `json:"assets"`
}

type ghReleaseAsset struct {
	Name               string `json:"name"`
	Size               int64  `json:"size"`
	BrowserDownloadURL string `json:"browser_download_url"`
}

type mobileAppUpdateOptions struct {
	Repo                  string
	APIBaseURL            string
	DownloadBaseURL       string
	NetworkConfigFn       func() updater.NetworkConfig
	CurrentVersionFn      func() version.Info
	HTTPClient            *http.Client
	NowFn                 func() time.Time
	AllowInsecureTestHTTP bool
	AllowedExtraHosts     []string
}

type mobileAppUpdateService struct {
	repo                  string
	apiBaseURL            string
	downloadBaseURL       string
	networkConfigFn       func() updater.NetworkConfig
	currentVersionFn      func() version.Info
	customHTTPClient      *http.Client
	nowFn                 func() time.Time
	allowInsecureTestHTTP bool
	allowedHosts          map[string]struct{}

	mu              sync.Mutex
	cachedRelease   *MobileAppUpdateStatus
	cachedReleaseAt time.Time
}

func newMobileAppUpdateService(opts mobileAppUpdateOptions) *mobileAppUpdateService {
	repo := strings.TrimSpace(opts.Repo)
	if repo == "" {
		repo = updater.DefaultRepo
	}
	apiBase := strings.TrimRight(strings.TrimSpace(opts.APIBaseURL), "/")
	if apiBase == "" {
		apiBase = defaultGitHubAPIBase
	}
	dlBase := strings.TrimRight(strings.TrimSpace(opts.DownloadBaseURL), "/")
	if dlBase == "" {
		dlBase = defaultGitHubDownloadBase
	}
	netCfgFn := opts.NetworkConfigFn
	if netCfgFn == nil {
		netCfgFn = func() updater.NetworkConfig { return updater.NetworkConfig{Mode: updater.NetworkModeDirect} }
	}
	curVerFn := opts.CurrentVersionFn
	if curVerFn == nil {
		curVerFn = version.Current
	}
	nowFn := opts.NowFn
	if nowFn == nil {
		nowFn = time.Now
	}

	hosts := map[string]struct{}{
		"api.github.com":                       {},
		"github.com":                           {},
		"objects.githubusercontent.com":        {},
		"release-assets.githubusercontent.com": {},
	}
	allowInsecure := opts.AllowInsecureTestHTTP
	for _, rawBase := range []string{opts.APIBaseURL, opts.DownloadBaseURL} {
		if strings.TrimSpace(rawBase) == "" {
			continue
		}
		if u, err := url.Parse(rawBase); err == nil && u.Hostname() != "" {
			hosts[strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))] = struct{}{}
			if strings.EqualFold(u.Scheme, "http") {
				allowInsecure = true
			}
		}
	}
	for _, h := range opts.AllowedExtraHosts {
		if norm := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(h), ".")); norm != "" {
			hosts[norm] = struct{}{}
		}
	}

	return &mobileAppUpdateService{
		repo:                  repo,
		apiBaseURL:            apiBase,
		downloadBaseURL:       dlBase,
		networkConfigFn:       netCfgFn,
		currentVersionFn:      curVerFn,
		customHTTPClient:      opts.HTTPClient,
		nowFn:                 nowFn,
		allowInsecureTestHTTP: allowInsecure,
		allowedHosts:          hosts,
	}
}

func (s *mobileAppUpdateService) HandleGetAppUpdate(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")

	channel := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("channel")))
	if channel == "" {
		channel = "release"
	}
	if channel != "release" && channel != "dev" {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"error": "invalid channel (expected release or dev)",
		})
		return
	}
	refresh := strings.TrimSpace(r.URL.Query().Get("refresh")) == "1"

	ctx, cancel := context.WithTimeout(r.Context(), mobileUpdateFetchTimeout)
	defer cancel()

	st, err := s.CheckUpdate(ctx, channel, refresh)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"error": err.Error(),
		})
		return
	}
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(st)
}

func (s *mobileAppUpdateService) CheckUpdate(ctx context.Context, channel string, refresh bool) (*MobileAppUpdateStatus, error) {
	if channel != "release" && channel != "dev" {
		return nil, fmt.Errorf("invalid channel %q", channel)
	}
	cur := s.currentVersionFn()

	if channel == "release" && !refresh {
		s.mu.Lock()
		if s.cachedRelease != nil && s.nowFn().Sub(s.cachedReleaseAt) < mobileUpdateCacheTTL {
			copyVal := *s.cachedRelease
			s.mu.Unlock()
			return &copyVal, nil
		}
		s.mu.Unlock()
	}

	st, err := s.fetchChannelStatus(ctx, cur, channel)
	if err != nil {
		return nil, err
	}

	if channel == "release" {
		s.mu.Lock()
		copyVal := *st
		s.cachedRelease = &copyVal
		s.cachedReleaseAt = s.nowFn()
		s.mu.Unlock()
	}
	return st, nil
}

func (s *mobileAppUpdateService) baseStatus(cur version.Info, channel string) *MobileAppUpdateStatus {
	curVer := strings.TrimSpace(cur.Version)
	if curVer == "" {
		curVer = "dev-local"
	}
	curChan := strings.TrimSpace(cur.Channel)
	if curChan == "" {
		curChan = "local"
	}
	curCommit := strings.TrimSpace(cur.ShortCommit)
	if curCommit == "" {
		curCommit = strings.TrimSpace(cur.Commit)
		if len(curCommit) > 7 {
			curCommit = curCommit[:7]
		}
	}
	return &MobileAppUpdateStatus{
		Available:      false,
		Channel:        channel,
		CurrentVersion: curVer,
		CurrentCommit:  curCommit,
		CurrentChannel: curChan,
	}
}

func (s *mobileAppUpdateService) fetchChannelStatus(
	ctx context.Context,
	cur version.Info,
	channel string,
) (*MobileAppUpdateStatus, error) {
	out := s.baseStatus(cur, channel)

	var (
		tag          string
		releaseURL   string
		buildsURL    string
		apkURL       string
		apkSizeBytes int64
	)

	apiURL := fmt.Sprintf("%s/repos/%s/releases/latest", s.apiBaseURL, s.repo)
	if channel == "dev" {
		apiURL = fmt.Sprintf("%s/repos/%s/releases/tags/dev-latest", s.apiBaseURL, s.repo)
	}

	rawAPI, _, apiErr := s.fetchURL(ctx, apiURL, "application/vnd.github+json")
	switch {
	case apiErr == nil:
		var rel ghReleaseDocument
		if err := json.Unmarshal(rawAPI, &rel); err != nil {
			return nil, fmt.Errorf("decode github release metadata: %w", err)
		}
		tag = strings.TrimSpace(rel.TagName)
		releaseURL = strings.TrimSpace(rel.HTMLURL)
		for _, asset := range rel.Assets {
			switch asset.Name {
			case mobileBuildsAssetName:
				buildsURL = strings.TrimSpace(asset.BrowserDownloadURL)
			case expectedAndroidAPKAsset:
				apkURL = strings.TrimSpace(asset.BrowserDownloadURL)
				apkSizeBytes = asset.Size
			}
		}
		if buildsURL == "" {
			// Release exists (e.g. older release before Android APK support) without mobile-builds.json.
			return out, nil
		}
	case errors.Is(apiErr, errMobileUpdateNotFound):
		return out, nil
	case errors.Is(apiErr, errMobileUpdateRateLimited):
		// Shared mobile carrier NAT IPs can hit GitHub's unauthenticated API rate limit;
		// fall back directly to GitHub Releases download redirect (no API quota).
		if channel == "dev" {
			tag = "dev-latest"
			buildsURL = fmt.Sprintf("%s/%s/releases/download/dev-latest/%s", s.downloadBaseURL, s.repo, mobileBuildsAssetName)
		} else {
			buildsURL = fmt.Sprintf("%s/%s/releases/latest/download/%s", s.downloadBaseURL, s.repo, mobileBuildsAssetName)
		}
	default:
		return nil, apiErr
	}

	rawBuilds, resolvedTag, buildsErr := s.fetchURL(ctx, buildsURL, "application/json")
	if buildsErr != nil {
		if errors.Is(buildsErr, errMobileUpdateNotFound) {
			return out, nil
		}
		return nil, buildsErr
	}
	if tag == "" && resolvedTag != "" {
		tag = resolvedTag
	}

	entry, err := parseAndValidateMobileBuilds(rawBuilds)
	if err != nil {
		return nil, err
	}

	if tag == "" {
		if channel == "dev" {
			tag = "dev-latest"
		} else if releaseTagRe.MatchString(entry.Version) {
			tag = entry.Version
		}
	}
	if apkURL == "" && tag != "" {
		apkURL = fmt.Sprintf("%s/%s/releases/download/%s/%s", s.downloadBaseURL, s.repo, url.PathEscape(tag), expectedAndroidAPKAsset)
	}
	if releaseURL == "" && tag != "" {
		releaseURL = fmt.Sprintf("%s/%s/releases/tag/%s", s.downloadBaseURL, s.repo, url.PathEscape(tag))
	}

	if err := s.validateAPKDownloadURL(apkURL); err != nil {
		return nil, err
	}
	if releaseURL != "" {
		if err := s.validateReleasePageURL(releaseURL); err != nil {
			releaseURL = ""
		}
	}

	out.Available = true
	out.TargetVersion = entry.Version
	out.TargetCommit = entry.Commit
	out.BuiltAt = entry.BuiltAt
	out.DownloadURL = apkURL
	out.SHA256 = entry.SHA256
	out.SizeBytes = apkSizeBytes
	out.ReleaseURL = releaseURL
	out.SigningMode = entry.SigningMode
	out.UpdateAvailable = version.NeedsUpdateAt(cur, channel, entry.Version, entry.Commit, entry.BuiltAt)
	return out, nil
}

func parseAndValidateMobileBuilds(raw []byte) (*mobileAndroidBuildEntry, error) {
	var doc mobileBuildsDocument
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("decode %s: %w", mobileBuildsAssetName, err)
	}
	if doc.SchemaVersion != 1 {
		return nil, fmt.Errorf("unsupported %s schema_version %d", mobileBuildsAssetName, doc.SchemaVersion)
	}
	android := doc.Platforms.Android
	if android == nil {
		return nil, fmt.Errorf("%s missing platforms.android entry", mobileBuildsAssetName)
	}
	android.Version = strings.TrimSpace(android.Version)
	android.Commit = strings.TrimSpace(android.Commit)
	android.SHA256 = strings.TrimSpace(android.SHA256)
	android.Asset = strings.TrimSpace(android.Asset)
	android.SigningMode = strings.TrimSpace(android.SigningMode)
	android.BuiltAt = strings.TrimSpace(android.BuiltAt)

	if android.Version == "" || hasASCIIControlChars(android.Version) {
		return nil, fmt.Errorf("%s has invalid android.version", mobileBuildsAssetName)
	}
	if android.Asset != expectedAndroidAPKAsset {
		return nil, fmt.Errorf("%s has unexpected android.asset %q", mobileBuildsAssetName, android.Asset)
	}
	if !sha256LowerHexRe.MatchString(android.SHA256) {
		return nil, fmt.Errorf("%s has invalid android.sha256", mobileBuildsAssetName)
	}
	return android, nil
}

func (s *mobileAppUpdateService) validateAPKDownloadURL(rawURL string) error {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || hasASCIIControlChars(trimmed) {
		return fmt.Errorf("mobile APK download URL is empty or invalid")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("invalid mobile APK download URL: %w", err)
	}
	if u.Opaque != "" || u.User != nil {
		return fmt.Errorf("mobile APK download URL must not contain userinfo or opaque path")
	}
	if strings.Contains(u.Path, "..") || strings.Contains(u.RawPath, "..") {
		return fmt.Errorf("mobile APK download URL must not contain path traversal")
	}
	scheme := strings.ToLower(u.Scheme)
	if s.allowInsecureTestHTTP {
		if scheme != "https" && scheme != "http" {
			return fmt.Errorf("unsupported mobile APK download URL scheme %q", u.Scheme)
		}
	} else if scheme != "https" {
		return fmt.Errorf("mobile APK download URL must use https")
	}

	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if _, ok := s.allowedHosts[host]; !ok {
		return fmt.Errorf("disallowed mobile APK download host %q", host)
	}
	if host == "github.com" {
		prefix := "/" + s.repo + "/releases/download/"
		if !strings.HasPrefix(u.Path, prefix) || !strings.HasSuffix(u.Path, "/"+expectedAndroidAPKAsset) {
			return fmt.Errorf("mobile APK download URL path %q is outside %s releases", u.Path, s.repo)
		}
	} else if host == "api.github.com" {
		return fmt.Errorf("mobile APK download URL must not target api.github.com")
	}
	return nil
}

func (s *mobileAppUpdateService) validateReleasePageURL(rawURL string) error {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || hasASCIIControlChars(trimmed) {
		return fmt.Errorf("invalid release page URL")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Opaque != "" || u.User != nil {
		return fmt.Errorf("invalid release page URL")
	}
	scheme := strings.ToLower(u.Scheme)
	if !s.allowInsecureTestHTTP && scheme != "https" {
		return fmt.Errorf("release page URL must use https")
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host != "github.com" {
		if !s.allowInsecureTestHTTP {
			return fmt.Errorf("release page URL must target github.com")
		}
		if _, ok := s.allowedHosts[host]; !ok {
			return fmt.Errorf("disallowed release page host %q", host)
		}
	}
	prefix := "/" + s.repo + "/releases/"
	if !strings.HasPrefix(u.Path, prefix) {
		return fmt.Errorf("release page URL outside %s releases", s.repo)
	}
	return nil
}

func (s *mobileAppUpdateService) fetchURL(ctx context.Context, rawURL, accept string) ([]byte, string, error) {
	netCfg := updater.NormalizeNetworkConfig(s.networkConfigFn())
	extraHost := ""
	requestURL := rawURL
	if netCfg.Mode == updater.NetworkModeMirror && netCfg.MirrorURL != "" {
		if rewritten, err := updater.RewriteMirrorURL(netCfg.MirrorURL, rawURL); err == nil {
			requestURL = rewritten
			extraHost = updater.MirrorHost(netCfg.MirrorURL)
		}
	}
	if err := s.validateFetchURL(requestURL, extraHost); err != nil {
		return nil, "", err
	}

	var resolvedTag string
	captureTag := func(u *url.URL) {
		if u == nil {
			return
		}
		prefix := "/" + s.repo + "/releases/download/"
		if idx := strings.Index(u.Path, prefix); idx >= 0 {
			rest := u.Path[idx+len(prefix):]
			if slash := strings.IndexByte(rest, '/'); slash > 0 {
				if candidate := rest[:slash]; releaseTagRe.MatchString(candidate) {
					resolvedTag = candidate
				}
			}
		}
	}

	hc, closeTransport, err := s.buildHTTPClient(netCfg, extraHost, captureTag)
	if err != nil {
		return nil, "", err
	}
	defer closeTransport()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, requestURL, nil)
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("User-Agent", "Hydra-Mobile-Updater")
	if accept != "" {
		req.Header.Set("Accept", accept)
	}

	resp, err := hc.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()

	captureTag(resp.Request.URL)

	switch resp.StatusCode {
	case http.StatusOK:
		body, err := io.ReadAll(io.LimitReader(resp.Body, maxMobileUpdateBodyBytes+1))
		if err != nil {
			return nil, "", err
		}
		if len(body) > maxMobileUpdateBodyBytes {
			return nil, "", fmt.Errorf("update metadata response exceeds %d bytes", maxMobileUpdateBodyBytes)
		}
		return body, resolvedTag, nil
	case http.StatusNotFound:
		return nil, "", errMobileUpdateNotFound
	case http.StatusForbidden, http.StatusTooManyRequests:
		return nil, "", errMobileUpdateRateLimited
	default:
		return nil, "", fmt.Errorf("update metadata request returned HTTP %d", resp.StatusCode)
	}
}

func (s *mobileAppUpdateService) validateFetchURL(rawURL, extraHost string) error {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || hasASCIIControlChars(trimmed) {
		return fmt.Errorf("invalid fetch URL")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Opaque != "" || u.User != nil {
		return fmt.Errorf("invalid fetch URL")
	}
	scheme := strings.ToLower(u.Scheme)
	if s.allowInsecureTestHTTP {
		if scheme != "https" && scheme != "http" {
			return fmt.Errorf("unsupported URL scheme %q", u.Scheme)
		}
	} else if scheme != "https" {
		return fmt.Errorf("URL scheme %q must be https", u.Scheme)
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if _, ok := s.allowedHosts[host]; ok {
		return nil
	}
	if extraHost != "" && host == strings.ToLower(strings.TrimSuffix(extraHost, ".")) {
		return nil
	}
	return fmt.Errorf("disallowed update metadata host %q", host)
}

func (s *mobileAppUpdateService) buildHTTPClient(
	netCfg updater.NetworkConfig,
	extraHost string,
	onRedirect func(*url.URL),
) (*http.Client, func(), error) {
	checkRedirect := func(req *http.Request, via []*http.Request) error {
		if len(via) >= maxMobileUpdateRedirects {
			return fmt.Errorf("stopped after %d redirects", maxMobileUpdateRedirects)
		}
		if err := s.validateFetchURL(req.URL.String(), extraHost); err != nil {
			return err
		}
		if onRedirect != nil {
			onRedirect(req.URL)
		}
		return nil
	}

	if s.customHTTPClient != nil {
		cp := *s.customHTTPClient
		cp.CheckRedirect = checkRedirect
		return &cp, func() {}, nil
	}

	tr, err := updater.NewHTTPTransport(netCfg, s.allowInsecureTestHTTP, 10*time.Second, mobileUpdateFetchTimeout)
	if err != nil {
		return nil, nil, err
	}
	hc := &http.Client{
		Transport:     tr,
		Timeout:       mobileUpdateFetchTimeout,
		CheckRedirect: checkRedirect,
	}
	return hc, tr.CloseIdleConnections, nil
}

func hasASCIIControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}
