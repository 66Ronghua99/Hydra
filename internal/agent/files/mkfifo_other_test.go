//go:build !unix

package files

func createTestFIFO(_ string) (bool, error) {
	return false, nil
}
