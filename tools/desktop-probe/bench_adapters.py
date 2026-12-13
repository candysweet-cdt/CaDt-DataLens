"""仅在新建的临时文件夹、独立 Chrome 本地页面上检查 AppRead。
只记录布尔值和计数，不保存窗口、路径或页面内容。
"""
import argparse
import ctypes
import json
from pathlib import Path
import subprocess
import tempfile
import time

from ab_e2e import e2e


def read(server, window, operation):
    args = {"window": window, "operation": operation}
    if operation == "page":
        args["max_chars"] = 64000
    r = server.call("AppRead", args)
    if r.is_error:
        raise RuntimeError(operation + " failed: " + r.text[:120])
    return r.text if operation == "page" else json.loads(r.text)


def explorer(server, work):
    folder = Path(tempfile.mkdtemp(prefix="adapter-check-", dir=work))
    (folder / "probe-sample.txt").write_text("synthetic", encoding="utf-8")
    title = folder.name
    def windows():
        return [h for suffix in ("", " - 文件资源管理器", " - File Explorer")
                for h in e2e.windows_titled(title + suffix)]
    assert not windows()
    subprocess.Popen(["explorer.exe", "/n,", str(folder)])
    if not e2e.wait_until(windows, 8):
        raise RuntimeError("未找到唯一临时文件夹窗口")
    hwnd, = windows()
    try:
        time.sleep(.7)
        assert e2e.force_foreground(hwnd)
        assert read(server, title, "capabilities")["adapter"] == "explorer"
        data = read(server, title, "folder")
        return {"address": title in data["address"],
                "sample": any("probe-sample" in i["name"] for i in data["items"])}
    finally:
        if windows() == [hwnd]:
            e2e._user32.PostMessageW(hwnd, 0x10, 0, 0)


def browser_tabs(server, work):
    root = Path(work)
    names = [root.name + "-one", root.name + "-two"]
    paths = []
    for name in names:
        file = root / (name + ".html")
        file.write_text(f"<title>{name}</title><p>fixture</p>", encoding="utf-8")
        paths.append(file.as_uri())
    proc = subprocess.Popen([e2e.find_chrome(), "--user-data-dir=" + str(root / "tabs"),
                             "--no-first-run", "--no-default-browser-check", "--disable-background-mode",
                             "--new-window", *paths])
    def ours():
        hwnd = e2e.foreground_hwnd()
        pid = ctypes.c_ulong()
        e2e._user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value != proc.pid:
            return None
        buf = ctypes.create_unicode_buffer(512)
        e2e._user32.GetWindowTextW(hwnd, buf, 512)
        return hwnd if root.name in buf.value else None
    try:
        assert e2e.wait_until(ours, 12)
        time.sleep(1)
        tabs = read(server, root.name, "tabs")["items"]
        return {"matched": sum(any(name in t["name"] for t in tabs) for name in names),
                "selected": sum(t["selected"] == "on" for t in tabs)}
    finally:
        hwnd = ours()
        if hwnd:
            e2e._user32.PostMessageW(hwnd, 0x10, 0, 0)
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.terminate()


def browser(server, work):
    web = e2e.WebFixture(work)
    title = e2e.WEB_TITLE
    assert not e2e.windows_titled(title)
    try:
        web.start()
        hwnd, = e2e.windows_titled(title)
        assert e2e.force_foreground(hwnd)
        assert read(server, title, "capabilities")["adapter"] == "browser"
        server.call("Screenshot", {"window": title})
        assert e2e.wait_until(lambda: "Web-Unique" in server.call("Snapshot", {"window": title}).text, 6)
        page = read(server, title, "page")
        tabs = read(server, title, "tabs")
        return {"rows": sum(f"Web-{i:03d}" in page for i in range(300)), "tabs": len(tabs["items"])}
    finally:
        web.stop()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--probe", required=True)
    args = parser.parse_args()
    work = tempfile.mkdtemp(prefix="adapter-")
    server = e2e.Server(args.probe, work)
    server.command = [str(Path(args.probe).resolve()), "mcp"]
    try:
        server.initialize()
        result = {"explorer": explorer(server, work), "browser": browser(server, work),
                  "tabs": browser_tabs(server, work)}
        print(json.dumps(result))
        assert all(result["explorer"].values()) and result["browser"]["rows"] == 300
        assert result["tabs"] == {"matched": 2, "selected": 1}
    finally:
        server.stop()
