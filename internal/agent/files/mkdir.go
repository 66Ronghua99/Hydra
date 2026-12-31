package files

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// Mkdir creates a directory (and any missing intermediate parent directories, like
// `mkdir -p`) strictly inside `*os.Root`, validating every segment against symlinks,
// `.git`, secret globs, and host hard-deny rules. Existing leaf paths return ERR_CONFLICT.
func (s *Service) Mkdir(req protocol.FileMkdirRequest) (*protocol.FileMkdirResponse, *protocol.RPCError) {
	projReal, rpcErr := s.resolveWritableProject(req.ProjectPath, req.WorkroomID)
	if rpcErr != nil {
		return nil, rpcErr
	}
	cleanRel, rpcErr := s.validateRelativeWritePath(projReal, req.Path)
	if rpcErr != nil {
		return nil, rpcErr
	}
	if wgErr := s.checkWorkroomTargetWritable(projReal, cleanRel, req.WorkroomID, false); wgErr != nil {
		return nil, wgErr
	}

	rawSegs := strings.Split(filepath.ToSlash(cleanRel), "/")
	segs := make([]string, 0, len(rawSegs))
	for _, seg := range rawSegs {
		if seg == "" || seg == "." {
			continue
		}
		segs = append(segs, seg)
	}
	if len(segs) == 0 {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "a non-root directory path is required"}
	}

	cur, err := os.OpenRoot(projReal)
	if err != nil {
		return nil, mapRootFSErr(err, "")
	}
	defer func() {
		if cur != nil {
			_ = cur.Close()
		}
	}()

	for i, seg := range segs {
		isLeaf := i == len(segs)-1
		info, lerr := cur.Lstat(seg)
		if lerr == nil {
			if fssec.IsReparseOrSymlink(info) {
				return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "creating directory through symlinks is blocked"}
			}
			if isLeaf {
				return nil, &protocol.RPCError{Code: protocol.ErrConflict, Message: "directory or file already exists"}
			}
			if !info.IsDir() {
				return nil, &protocol.RPCError{Code: protocol.ErrConflict, Message: "parent path exists and is not a directory"}
			}
		} else if errors.Is(lerr, os.ErrNotExist) {
			if mkErr := cur.Mkdir(seg, 0o755); mkErr != nil {
				return nil, mapRootFSErr(mkErr, "directory already exists")
			}
		} else {
			return nil, mapRootFSErr(lerr, "directory or file already exists")
		}

		if !isLeaf {
			nextRoot, oerr := cur.OpenRoot(seg)
			if oerr != nil {
				return nil, mapRootFSErr(oerr, "")
			}
			_ = cur.Close()
			cur = nextRoot
		}
	}

	return &protocol.FileMkdirResponse{
		Path: filepath.ToSlash(cleanRel),
	}, nil
}
