package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxFeedUsername = 256
	maxFeedPassword = 1024
)

var (
	errFeedKeyUnavailable = errors.New("feed credential key unavailable")
	errFeedAuthRejected   = errors.New("private feed authentication rejected")
	errFeedCredentials    = errors.New("invalid feed credentials")
)

// This type is never part of a feed record or a poll result.
type feedCredentials struct{ username, password string }

func (c feedCredentials) valid() bool {
	return len(c.username) > 0 && len(c.username) <= maxFeedUsername && len(c.password) <= maxFeedPassword &&
		!strings.Contains(c.username, ":") && strings.IndexFunc(c.username, unicode.IsControl) == -1 &&
		strings.IndexFunc(c.password, unicode.IsControl) == -1 && utf8.ValidString(c.username) && utf8.ValidString(c.password)
}

func (c *feedCredentials) UnmarshalJSON(data []byte) error {
	var user, pass basicField
	keys, err := decodeObject(data, map[string]any{"username": &user, "password": &pass})
	if err != nil || !keys["username"] || !keys["password"] {
		return errFeedCredentials
	}
	pair := feedCredentials{string(user), string(pass)}
	if !pair.valid() {
		return errFeedCredentials
	}
	*c = pair
	return nil
}

type basicField string

func (s *basicField) UnmarshalJSON(data []byte) error {
	var value string
	if err := json.Unmarshal(data, &value); err != nil || len(data) == 0 || data[0] != '"' {
		return errFeedCredentials
	}
	// encoding/json silently substitutes U+FFFD for unpaired surrogates. Do
	// not change the password; allow actual U+FFFD and valid surrogate pairs.
	if strings.ContainsRune(value, utf8.RuneError) {
		for i := 1; i < len(data)-1; i++ {
			if data[i] != '\\' {
				continue
			}
			i++
			if data[i] != 'u' {
				continue
			}
			r, _ := strconv.ParseUint(string(data[i+1:i+5]), 16, 16)
			i += 4
			if r >= 0xd800 && r <= 0xdfff {
				if r >= 0xdc00 || i+6 >= len(data) || !bytes.Equal(data[i+1:i+3], []byte(`\u`)) {
					return errFeedCredentials
				}
				low, err := strconv.ParseUint(string(data[i+3:i+7]), 16, 16)
				if err != nil || low < 0xdc00 || low > 0xdfff {
					return errFeedCredentials
				}
				i += 6
			}
		}
	}
	*s = basicField(value)
	return nil
}

func loadFeedKey(path string) (cipher.AEAD, error) {
	// The operator controls the path and its parent directory. Check before
	// opening to avoid blocking on special files, and again on the open file.
	info, err := os.Stat(path)
	if err != nil || !privateKeyFile(info) {
		return nil, errFeedKeyUnavailable
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, errFeedKeyUnavailable
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) || !privateKeyFile(opened) {
		return nil, errFeedKeyUnavailable
	}
	var key [32]byte
	defer clear(key[:])
	if _, err := io.ReadFull(f, key[:]); err != nil {
		return nil, errFeedKeyUnavailable
	}
	var extra [1]byte
	if n, err := f.Read(extra[:]); n != 0 || err != io.EOF {
		return nil, errFeedKeyUnavailable
	}
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, errFeedKeyUnavailable
	}
	return cipher.NewGCMWithRandomNonce(block)
}

func privateKeyFile(info os.FileInfo) bool {
	return info.Mode().IsRegular() && info.Mode().Perm()&0077 == 0 && info.Size() == 32
}

func feedCredentialAAD(id int64, url string) []byte {
	// A copied row or altered destination must never decrypt successfully.
	return fmt.Appendf(nil, "dripfeed/rss-basic/v1\x00%d\x00%s", id, url)
}

func (c feedCredentials) seal(key cipher.AEAD, id int64, url string) []byte {
	plain := make([]byte, 0, len(c.username)+1+len(c.password))
	plain = append(plain, c.username...)
	plain = append(plain, ':')
	plain = append(plain, c.password...)
	defer clear(plain)
	return key.Seal(nil, nil, plain, feedCredentialAAD(id, url))
}

func openFeedCredentials(key cipher.AEAD, id int64, url string, sealed []byte) (feedCredentials, error) {
	if key == nil || len(sealed) < key.Overhead()+2 || len(sealed) > key.Overhead()+maxFeedUsername+1+maxFeedPassword {
		return feedCredentials{}, errFeedKeyUnavailable
	}
	plain, err := key.Open(nil, nil, sealed, feedCredentialAAD(id, url))
	if err != nil {
		return feedCredentials{}, errFeedKeyUnavailable
	}
	defer clear(plain)
	username, password, found := bytes.Cut(plain, []byte{':'})
	c := feedCredentials{string(username), string(password)}
	if !found || !c.valid() {
		return feedCredentials{}, errFeedKeyUnavailable
	}
	return c, nil
}
