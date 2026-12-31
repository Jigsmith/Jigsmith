package main

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestCheckAddressNeedsAFixedPort(t *testing.T) {
	for _, address := range []string{":8092", "127.0.0.1:1", "[::]:65535"} {
		assert.NoError(t, checkAddress(address), address)
	}
	for _, address := range []string{"", ":", ":0", ":00", ":http", ":65536", ":-1", "8092"} {
		assert.Error(t, checkAddress(address), address)
	}
}
