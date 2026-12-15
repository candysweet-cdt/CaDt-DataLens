//go:build windows

package engine

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// A Chrome alias is a request for the installed browser, not a request to
// execute a similarly named shortcut. Never inherit a link's parameters,
// profile selection or working directory. No registration here grants access.
var errChromeInstall = errors.New("无法核验 Google Chrome 的标准安装位置或签名。请手动启动后指定唯一的浏览器窗口")
var trustDLL = windows.NewLazySystemDLL("wintrust.dll")
var trustProvider = trustDLL.NewProc("WTHelperProvDataFromStateData")
var trustSigner = trustDLL.NewProc("WTHelperGetProvSignerFromChain")
var trustCertificate = trustDLL.NewProc("WTHelperGetProvCertFromChain")
var copyTrustHeader = kernel32.NewProc("RtlMoveMemory")

func chromeAlias(name string) bool {
	exe, _ := resolveAppAlias(name)
	return exe == "chrome.exe"
}

func installedChrome() (appTarget, error) {
	var roots []string
	for _, folder := range []*windows.KNOWNFOLDERID{windows.FOLDERID_ProgramFiles, windows.FOLDERID_ProgramFilesX86, windows.FOLDERID_ProgramFilesX64, windows.FOLDERID_LocalAppData} {
		if root, err := windows.KnownFolderPath(folder, windows.KF_FLAG_DONT_VERIFY); err == nil && root != "" {
			roots = append(roots, root)
		}
	}
	return chooseChrome(roots, localImage, signedChrome)
}

func chooseChrome(roots []string, image func(string) (appTarget, error), signed func(string) bool) (appTarget, error) {
	var found appTarget
	seen := make(map[string]bool)
	for _, root := range roots {
		path := filepath.Join(root, "Google", "Chrome", "Application", "chrome.exe")
		key := strings.ToLower(path)
		if seen[key] {
			continue
		}
		seen[key] = true
		a, err := image(path)
		if err != nil || a.stamp == "" || !strings.EqualFold(a.image, path) || a.id != a.image || !signed(path) {
			continue
		}
		// The same local file must still be at this path after verification.
		if after, err := image(path); err != nil || a != after {
			return appTarget{}, errChangedApp
		}
		if found.id != "" {
			return appTarget{}, errAmbiguous
		}
		found = a
	}
	if found.id == "" {
		return appTarget{}, errChromeInstall
	}
	return found, nil
}

// Ask Windows to verify the file locally, with no UI, URL fetch or online
// revocation lookup. Read the leaf of the *verified signer*, not an arbitrary
// certificate in the embedded chain or a vendor name from file properties.
func signedChrome(path string) bool {
	src, err := windows.UTF16PtrFromString(path)
	if err != nil || trustProvider.Find() != nil || trustSigner.Find() != nil || trustCertificate.Find() != nil || copyTrustHeader.Find() != nil {
		return false
	}
	file := windows.WinTrustFileInfo{Size: uint32(unsafe.Sizeof(windows.WinTrustFileInfo{})), FilePath: src}
	data := windows.WinTrustData{
		Size: uint32(unsafe.Sizeof(windows.WinTrustData{})), UIChoice: windows.WTD_UI_NONE,
		RevocationChecks: windows.WTD_REVOKE_NONE, ProvFlags: windows.WTD_CACHE_ONLY_URL_RETRIEVAL,
		UnionChoice: windows.WTD_CHOICE_FILE, StateAction: windows.WTD_STATEACTION_VERIFY,
		FileOrCatalogOrBlobOrSgnrOrCert: unsafe.Pointer(&file),
	}
	verify := func() error {
		return windows.WinVerifyTrustEx(windows.InvalidHWND, &windows.WINTRUST_ACTION_GENERIC_VERIFY_V2, &data)
	}
	err = verify()
	defer func() { data.StateAction = windows.WTD_STATEACTION_CLOSE; _ = verify() }()
	if err != nil || data.StateData == 0 {
		return false
	}
	provider, _, _ := trustProvider.Call(uintptr(data.StateData))
	if provider == 0 {
		return false
	}
	signer, _, _ := trustSigner.Call(provider, 0, 0, 0)
	if signer == 0 {
		return false
	}
	cert, _, _ := trustCertificate.Call(signer, 0)
	if cert == 0 {
		return false
	}
	// Copy the documented CRYPT_PROVIDER_CERT prefix while WinTrust owns it.
	var leaf struct {
		size    uint32
		context *windows.CertContext
	}
	copyTrustHeader.Call(uintptr(unsafe.Pointer(&leaf)), cert, unsafe.Sizeof(leaf))
	if uintptr(leaf.size) < unsafe.Sizeof(leaf) || leaf.context == nil {
		return false
	}
	var name [128]uint16
	n := windows.CertGetNameString(leaf.context, windows.CERT_NAME_SIMPLE_DISPLAY_TYPE, 0, nil, &name[0], uint32(len(name)))
	return n > 1 && n < uint32(len(name)) && windows.UTF16ToString(name[:]) == "Google LLC" && chromeVersionResource(path)
}

// Also reject unrelated signed Google applications renamed to chrome.exe.
func chromeVersionResource(path string) bool {
	var unused windows.Handle
	n, err := windows.GetFileVersionInfoSize(path, &unused)
	if err != nil || n == 0 || n > 1<<20 {
		return false
	}
	buf := make([]byte, n)
	info := unsafe.Pointer(&buf[0])
	if windows.GetFileVersionInfo(path, 0, n, info) != nil {
		return false
	}
	var ptr unsafe.Pointer
	var size uint32
	if windows.VerQueryValue(info, `\VarFileInfo\Translation`, unsafe.Pointer(&ptr), &size) != nil || ptr == nil || size < 4 {
		return false
	}
	langs := unsafe.Slice((*uint16)(ptr), 2)
	prefix := fmt.Sprintf(`\StringFileInfo\%04x%04x\`, langs[0], langs[1])
	for k, expected := range map[string]string{"OriginalFilename": "chrome.exe", "ProductName": "Google Chrome"} {
		if windows.VerQueryValue(info, prefix+k, unsafe.Pointer(&ptr), &size) != nil || ptr == nil || size == 0 || size > 128 || windows.UTF16ToString(unsafe.Slice((*uint16)(ptr), int(size))) != expected {
			return false
		}
	}
	return true
}
