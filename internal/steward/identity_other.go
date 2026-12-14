//go:build !windows

package steward

import (
	"errors"
	"os"
	"reflect"
)

func directoryIdentity(f *os.File) (string, error) {
	st, err := f.Stat()
	if err != nil {
		return "", err
	}
	v := reflect.Indirect(reflect.ValueOf(st.Sys()))
	if !v.IsValid() || v.Kind() != reflect.Struct {
		return "", errors.New("无法验证项目根身份")
	}
	dev, ino := v.FieldByName("Dev"), v.FieldByName("Ino")
	if !dev.IsValid() || !ino.IsValid() || !dev.CanInterface() || !ino.CanInterface() {
		return "", errors.New("无法验证项目根身份")
	}
	return digest(dev.Interface(), ino.Interface()), nil
}
