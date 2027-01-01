"""Windows-only primitives for the isolated Python interpreter shipped with PaneTide."""

import contextlib
import ctypes
from ctypes import wintypes
import hashlib
import os
from pathlib import Path
import queue
import subprocess
import threading

kernel = ctypes.WinDLL("kernel32", use_last_error=True)
kernel.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
kernel.CreateMutexW.restype = wintypes.HANDLE
kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
kernel.WaitForSingleObject.restype = wintypes.DWORD
kernel.ReleaseMutex.argtypes = [wintypes.HANDLE]
kernel.CloseHandle.argtypes = [wintypes.HANDLE]


@contextlib.contextmanager
def locked(path, timeout=52):
    """A process-bound lock, independent of atomic replacement of the data file."""
    name = hashlib.sha256(os.path.normcase(os.path.abspath(path)).encode()).hexdigest()
    handle = kernel.CreateMutexW(None, False, "Local\\PaneTide-" + name)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        result = kernel.WaitForSingleObject(handle, int(timeout * 1000))
        if result not in (0, 0x80):  # acquired normally or abandoned
            raise BlockingIOError("该程序正在使用中，请稍后重试")
        try:
            yield
        finally:
            kernel.ReleaseMutex(handle)
    finally:
        kernel.CloseHandle(handle)


def check_private(path):
    path = Path(path)
    if path.is_symlink() or path.is_junction():
        raise PermissionError("请选择实际文件或目录")
    if path.exists() and not path.is_dir():
        if not path.is_file() or path.stat().st_nlink != 1:
            raise PermissionError("文件位置无效")


class PipeReader:
    """select() on Windows supports sockets only. Block one reader on each pipe."""

    def __init__(self, *handles):
        self.ready = queue.Queue(8)
        self.data = {}
        for stream in handles:
            fd = stream if isinstance(stream, int) else stream.fileno()
            self.watch(fd, fd)

    def watch(self, fd, key):
        threading.Thread(target=self.pump, args=(fd, key), daemon=True).start()

    def pump(self, fd, key):
        while True:
            try:
                block = os.read(fd, 65536)
            except OSError:
                block = b""
            self.ready.put((key, block))
            if not block:
                break

    def wait(self, timeout):
        try:
            fd, block = self.ready.get(timeout=timeout)
        except queue.Empty:
            return []
        self.data[fd] = block
        return [fd]

    def read(self, fd):
        return self.data.pop(fd)


def stop(child):
    if child.poll() is None:
        try:
            subprocess.run(
                [
                    os.path.join(os.environ["SystemRoot"], "System32", "taskkill.exe"),
                    "/PID",
                    str(child.pid),
                    "/T",
                    "/F",
                ],
                timeout=3,
                capture_output=True,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        except (OSError, subprocess.TimeoutExpired):
            pass
        if child.poll() is None:
            child.kill()


@contextlib.contextmanager
def pinned(path, directory=False):
    # Opening with FILE_FLAG_OPEN_REPARSE_POINT and without FILE_SHARE_DELETE
    # pins the selected object across verification, including its ancestors.
    path = Path(path)
    check_private(path)
    create = kernel.CreateFileW
    create.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        ctypes.c_void_p,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    ]
    create.restype = wintypes.HANDLE
    h = create(
        str(path),
        0x80 if directory else 0x80000000,
        3,
        None,
        3,
        0x00200000 | (0x02000000 if directory else 0),
        None,
    )
    if h == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        check_private(path)
        buf = ctypes.create_unicode_buffer(32768)
        final = kernel.GetFinalPathNameByHandleW
        final.argtypes = [
            wintypes.HANDLE,
            wintypes.LPWSTR,
            wintypes.DWORD,
            wintypes.DWORD,
        ]
        n = final(h, buf, len(buf), 0)
        if (
            not 0 < n < len(buf)
            or Path(buf.value.removeprefix("\\\\?\\")) != path.absolute()
        ):
            raise PermissionError("文件路径已改变")
        yield h
    finally:
        kernel.CloseHandle(h)


@contextlib.contextmanager
def open_checked(path):
    with pinned(path), Path(path).open("rb") as f:
        yield f


@contextlib.contextmanager
def workspace(root, path):
    with contextlib.ExitStack() as stack:
        stack.enter_context(pinned(root, True))
        folder = root
        for part in path.relative_to(root).parent.parts:
            folder /= part
            stack.enter_context(pinned(folder, True))
        yield folder


def replace_file(client, folder, path, expected, body):
    import tempfile

    with tempfile.NamedTemporaryFile(dir=folder, delete=False) as tmp:
        tmp.write(body)
    try:
        if client.read(folder, path.name, True)[1] != expected:
            raise ValueError("审批后文件已变化，请重新读取")
        if expected is None:
            os.rename(tmp.name, path)
        else:
            os.replace(tmp.name, path)
    finally:
        Path(tmp.name).unlink(missing_ok=True)
    return {}


def protect(data):
    class Blob(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("data", ctypes.c_void_p)]

    storage = ctypes.create_string_buffer(data)
    original = Blob(len(data), ctypes.addressof(storage))
    encrypted = Blob()
    seal = ctypes.WinDLL("crypt32", use_last_error=True).CryptProtectData
    seal.argtypes = [
        ctypes.POINTER(Blob),
        wintypes.LPCWSTR,
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(Blob),
    ]
    if not seal(
        ctypes.byref(original), None, None, None, None, 1, ctypes.byref(encrypted)
    ):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return ctypes.string_at(encrypted.data, encrypted.size)
    finally:
        kernel.LocalFree.argtypes = [ctypes.c_void_p]
        kernel.LocalFree(encrypted.data)
