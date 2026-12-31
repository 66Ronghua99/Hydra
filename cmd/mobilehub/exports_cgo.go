//go:build cgo

package main

/*
#include <stdlib.h>
*/
import "C"

import "unsafe"

//export HydraMobileStart
func HydraMobileStart(dataDir, webDistDir, seedHex, controllerName *C.char) *C.char {
	var d, w, s, n string
	if dataDir != nil {
		d = C.GoString(dataDir)
	}
	if webDistDir != nil {
		w = C.GoString(webDistDir)
	}
	if seedHex != nil {
		s = C.GoString(seedHex)
	}
	if controllerName != nil {
		n = C.GoString(controllerName)
	}
	return C.CString(startJSON(d, w, s, n))
}

//export HydraMobileStop
func HydraMobileStop() *C.char {
	return C.CString(stopJSON())
}

//export HydraMobilePause
func HydraMobilePause() *C.char {
	return C.CString(pauseJSON())
}

//export HydraMobileResume
func HydraMobileResume() *C.char {
	return C.CString(resumeJSON())
}

//export HydraMobileInjectMDNS
func HydraMobileInjectMDNS(machineID, name, addressesCSV *C.char, port C.int) *C.char {
	var id, nm, addrs string
	if machineID != nil {
		id = C.GoString(machineID)
	}
	if name != nil {
		nm = C.GoString(name)
	}
	if addressesCSV != nil {
		addrs = C.GoString(addressesCSV)
	}
	return C.CString(injectMDNSJSON(id, nm, addrs, int(port)))
}

//export HydraMobileRemoveMDNS
func HydraMobileRemoveMDNS(machineID *C.char) *C.char {
	var id string
	if machineID != nil {
		id = C.GoString(machineID)
	}
	return C.CString(removeMDNSJSON(id))
}

//export HydraMobileFreeString
func HydraMobileFreeString(ptr *C.char) {
	if ptr != nil {
		C.free(unsafe.Pointer(ptr))
	}
}

func main() {}
