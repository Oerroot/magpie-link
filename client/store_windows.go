package main

import (
	"bytes"
	"golang.org/x/sys/windows"
	"unsafe"
)

func transform(data []byte, seal bool) ([]byte, error) {
	in := windows.DataBlob{Size: uint32(len(data)), Data: unsafe.SliceData(data)}
	var out windows.DataBlob
	var err error
	if seal {
		err = windows.CryptProtectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out)
	} else {
		err = windows.CryptUnprotectData(&in, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out)
	}
	if err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
	return bytes.Clone(unsafe.Slice(out.Data, out.Size)), nil
}

func protect(data []byte) ([]byte, error)   { return transform(data, true) }
func unprotect(data []byte) ([]byte, error) { return transform(data, false) }

var power = windows.NewLazySystemDLL("kernel32.dll").NewProc("SetThreadExecutionState")

func downloadsFolder() (string, error) { return windows.KnownFolderPath(windows.FOLDERID_Downloads, 0) }

func preventSleep() { power.Call(1) }
