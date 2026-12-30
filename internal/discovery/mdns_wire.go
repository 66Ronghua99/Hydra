package discovery

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"strings"
)

const (
	dnsTypeA    uint16 = 1
	dnsTypePTR  uint16 = 12
	dnsTypeTXT  uint16 = 16
	dnsTypeSRV  uint16 = 33
	dnsTypeANY  uint16 = 255
	dnsClassIN  uint16 = 1
	dnsClassQU  uint16 = 0x8001 // RFC 6762 §5.4 unicast-response requested
	dnsCacheFlg uint16 = 0x8001 // RFC 6762 §10.2 cache-flush bit

	dnsHeaderSize    = 12
	maxDNSNameJumps  = 16
	maxDNSNameLen    = 255 // RFC 1035 §2.3.4 max domain name wire length
	maxMDNSQuestions = 32
	maxMDNSRRs       = 128
)

type dnsQuestion struct {
	Name  string
	Type  uint16
	Class uint16
}

type dnsRR struct {
	Name  string
	Type  uint16
	Class uint16
	TTL   uint32
	RData []byte
}

func appendDNSName(dst []byte, name string) []byte {
	clean := strings.TrimSuffix(strings.TrimSpace(name), ".")
	if clean == "" {
		return append(dst, 0)
	}
	for _, label := range strings.Split(clean, ".") {
		if label == "" {
			continue
		}
		if len(label) > 63 {
			label = label[:63]
		}
		dst = append(dst, byte(len(label)))
		dst = append(dst, label...)
	}
	return append(dst, 0)
}

func decodeDNSName(msg []byte, offset int) (string, int, error) {
	if offset < 0 || offset >= len(msg) {
		return "", 0, errors.New("dns name offset out of range")
	}
	var labels []string
	cur := offset
	nextOffset := -1
	jumps := 0
	wireLen := 0

	for {
		if cur >= len(msg) {
			return "", 0, errors.New("truncated dns name")
		}
		length := int(msg[cur])
		if length == 0 {
			wireLen++ // root zero-length octet
			if wireLen > maxDNSNameLen {
				return "", 0, errors.New("dns name exceeds RFC 1035 max length")
			}
			if nextOffset == -1 {
				nextOffset = cur + 1
			}
			break
		}
		// Compression pointer (top two bits = 11)
		if length&0xC0 == 0xC0 {
			if cur+1 >= len(msg) {
				return "", 0, errors.New("truncated dns compression pointer")
			}
			ptr := int(binary.BigEndian.Uint16(msg[cur:cur+2]) & 0x3FFF)
			if ptr >= len(msg) {
				return "", 0, errors.New("invalid dns compression pointer")
			}
			if nextOffset == -1 {
				nextOffset = cur + 2
			}
			jumps++
			if jumps > maxDNSNameJumps {
				return "", 0, errors.New("dns compression pointer loop")
			}
			cur = ptr
			continue
		}
		if length&0xC0 != 0 {
			return "", 0, errors.New("unsupported dns label type")
		}
		wireLen += 1 + length
		if wireLen >= maxDNSNameLen {
			// Must still have at least 1 byte left for the root zero terminator.
			return "", 0, errors.New("dns name exceeds RFC 1035 max length")
		}
		cur++
		if cur+length > len(msg) {
			return "", 0, errors.New("truncated dns label")
		}
		labels = append(labels, string(msg[cur:cur+length]))
		cur += length
	}
	if len(labels) == 0 {
		return ".", nextOffset, nil
	}
	return strings.Join(labels, ".") + ".", nextOffset, nil
}

func encodeMDNSQuery(serviceName string) []byte {
	var buf []byte
	var hdr [dnsHeaderSize]byte
	binary.BigEndian.PutUint16(hdr[4:6], 1) // QDCOUNT = 1
	buf = append(buf, hdr[:]...)
	buf = appendDNSName(buf, serviceName)
	var tail [4]byte
	binary.BigEndian.PutUint16(tail[0:2], dnsTypePTR)
	binary.BigEndian.PutUint16(tail[2:4], dnsClassQU)
	buf = append(buf, tail[:]...)
	return buf
}

func appendDNSRR(dst []byte, name string, rrType, rrClass uint16, ttl uint32, rdata []byte) []byte {
	dst = appendDNSName(dst, name)
	var meta [10]byte
	binary.BigEndian.PutUint16(meta[0:2], rrType)
	binary.BigEndian.PutUint16(meta[2:4], rrClass)
	binary.BigEndian.PutUint32(meta[4:8], ttl)
	binary.BigEndian.PutUint16(meta[8:10], uint16(len(rdata)))
	dst = append(dst, meta[:]...)
	return append(dst, rdata...)
}

func encodeMDNSResponse(info MDNSAdvertiserInfo, ips []net.IP, ttl uint32) []byte {
	instanceLabel := sanitizeMDNSLabel(info.MachineID)
	instanceName := instanceLabel + "." + MDNSServiceName
	hostName := instanceLabel + ".local."

	var rrs []dnsRR
	// 1. PTR: _hydra-peer._tcp.local. -> <instance>._hydra-peer._tcp.local.
	ptrRData := appendDNSName(nil, instanceName)
	rrs = append(rrs, dnsRR{Name: MDNSServiceName, Type: dnsTypePTR, Class: dnsClassIN, TTL: ttl, RData: ptrRData})

	// 2. SRV: <instance> -> port + <host>.local.
	var srvRData []byte
	var srvHdr [6]byte
	binary.BigEndian.PutUint16(srvHdr[4:6], uint16(info.Port))
	srvRData = append(srvRData, srvHdr[:]...)
	srvRData = appendDNSName(srvRData, hostName)
	rrs = append(rrs, dnsRR{Name: instanceName, Type: dnsTypeSRV, Class: dnsCacheFlg, TTL: ttl, RData: srvRData})

	// 3. TXT: non-sensitive key=value records only
	txtEntries := []string{
		"machine_id=" + info.MachineID,
		"name=" + info.Name,
		"os=" + info.OS,
		"arch=" + info.Arch,
		"version=" + info.Version,
		fmt.Sprintf("port=%d", info.Port),
	}
	var txtRData []byte
	for _, kv := range txtEntries {
		if len(kv) > 255 {
			kv = kv[:255]
		}
		txtRData = append(txtRData, byte(len(kv)))
		txtRData = append(txtRData, kv...)
	}
	rrs = append(rrs, dnsRR{Name: instanceName, Type: dnsTypeTXT, Class: dnsCacheFlg, TTL: ttl, RData: txtRData})

	// 4. A records for LAN IPv4 addresses
	for _, ip := range ips {
		v4 := ip.To4()
		if v4 == nil {
			continue
		}
		rrs = append(rrs, dnsRR{Name: hostName, Type: dnsTypeA, Class: dnsCacheFlg, TTL: ttl, RData: v4})
	}

	var hdr [dnsHeaderSize]byte
	binary.BigEndian.PutUint16(hdr[2:4], 0x8400) // QR=1, AA=1 (authoritative mDNS response)
	binary.BigEndian.PutUint16(hdr[6:8], uint16(len(rrs)))
	out := append([]byte(nil), hdr[:]...)
	for _, rr := range rrs {
		out = appendDNSRR(out, rr.Name, rr.Type, rr.Class, rr.TTL, rr.RData)
	}
	return out
}

func decodeMDNSPacket(msg []byte) (isResponse bool, questions []dnsQuestion, answers []dnsRR, err error) {
	if len(msg) < dnsHeaderSize {
		return false, nil, nil, errors.New("dns packet too short")
	}
	flags := binary.BigEndian.Uint16(msg[2:4])
	isResponse = (flags & 0x8000) != 0
	qdCount := int(binary.BigEndian.Uint16(msg[4:6]))
	anCount := int(binary.BigEndian.Uint16(msg[6:8]))
	nsCount := int(binary.BigEndian.Uint16(msg[8:10]))
	arCount := int(binary.BigEndian.Uint16(msg[10:12]))

	totalRR := anCount + nsCount + arCount
	if qdCount > maxMDNSQuestions || totalRR > maxMDNSRRs {
		return isResponse, nil, nil, errors.New("dns packet exceeds resource record limit")
	}

	off := dnsHeaderSize
	for i := 0; i < qdCount; i++ {
		name, next, nerr := decodeDNSName(msg, off)
		if nerr != nil || next+4 > len(msg) {
			return isResponse, questions, answers, errors.New("malformed dns question")
		}
		q := dnsQuestion{
			Name:  name,
			Type:  binary.BigEndian.Uint16(msg[next : next+2]),
			Class: binary.BigEndian.Uint16(msg[next+2 : next+4]),
		}
		questions = append(questions, q)
		off = next + 4
	}

	for i := 0; i < totalRR; i++ {
		name, next, nerr := decodeDNSName(msg, off)
		if nerr != nil || next+10 > len(msg) {
			return isResponse, questions, answers, errors.New("malformed dns resource record")
		}
		rrType := binary.BigEndian.Uint16(msg[next : next+2])
		rrClass := binary.BigEndian.Uint16(msg[next+2 : next+4])
		ttl := binary.BigEndian.Uint32(msg[next+4 : next+8])
		rdLen := int(binary.BigEndian.Uint16(msg[next+8 : next+10]))
		dataStart := next + 10
		if dataStart+rdLen > len(msg) {
			return isResponse, questions, answers, errors.New("truncated dns rdata")
		}
		rdata := append([]byte(nil), msg[dataStart:dataStart+rdLen]...)
		answers = append(answers, dnsRR{
			Name:  name,
			Type:  rrType,
			Class: rrClass,
			TTL:   ttl,
			RData: rdata,
		})
		off = dataStart + rdLen
	}
	return isResponse, questions, answers, nil
}

func parseTXTMap(rdata []byte) map[string]string {
	out := make(map[string]string)
	off := 0
	for off < len(rdata) {
		n := int(rdata[off])
		off++
		if n == 0 || off+n > len(rdata) {
			break
		}
		entry := string(rdata[off : off+n])
		off += n
		if idx := strings.IndexByte(entry, '='); idx > 0 {
			out[strings.ToLower(strings.TrimSpace(entry[:idx]))] = strings.TrimSpace(entry[idx+1:])
		}
	}
	return out
}

func sanitizeMDNSLabel(raw string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
		if b.Len() >= 48 {
			break
		}
	}
	if b.Len() == 0 {
		return "hydra-node"
	}
	return b.String()
}
