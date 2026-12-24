//go:build !unix

package main

func createTestFIFO(_ string) (bool, error) {
	return false, nil
}
