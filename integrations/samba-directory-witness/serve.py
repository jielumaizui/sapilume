"""Serve exact, live Btrfs object status over a Samba share's protected control directory."""

import argparse
import base64
import ctypes
import errno
import fcntl
import hashlib
import hmac
import json
import os
import pwd
import stat
import subprocess
import time
import uuid
from pathlib import Path

CONTROL = ".sapilume-directory-witness"
LIMIT = 256 * 1024
BATCH = 96
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
AT_EMPTY_PATH = 0x1000
BTRFS_IOC_FS_INFO = 0x8400941F
libc = ctypes.CDLL(None, use_errno=True)


class FileHandle(ctypes.Structure):
    _fields_ = [("size", ctypes.c_uint), ("kind", ctypes.c_int), ("value", ctypes.c_ubyte * 128)]


def identity(fd):
    handle = FileHandle(128)
    if libc.name_to_handle_at(fd, b"", ctypes.byref(handle), ctypes.byref(ctypes.c_int()), AT_EMPTY_PATH):
        raise OSError(ctypes.get_errno(), "name_to_handle_at")
    return [handle.kind, bytes(handle.value[:handle.size]).hex()]


def wire(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=True).encode()


def checked_path(parts):
    return (
        isinstance(parts, list) and 0 < len(parts) <= 128 and parts[0] != CONTROL
        and all(isinstance(part, str) and part not in ("", ".", "..") and not any(c in part for c in ("/", "\\", "\0")) for part in parts)
    )


def observed_handle(root, uid, query):
    parts = query["path"]
    if not checked_path(parts):
        return None
    os.seteuid(uid)
    fd = None
    try:
        fd = os.open(".", DIRECTORY, dir_fd=root)
        for index, part in enumerate(parts):
            child = os.open(part, FILE if index == len(parts) - 1 else DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        snapshot = os.fstat(fd)
        if (
            not stat.S_ISREG(snapshot.st_mode) or snapshot.st_dev != os.fstat(root).st_dev
            or str(snapshot.st_ino) != query["ino"]
        ):
            return None
        return identity(fd)
    except OSError:
        return None
    finally:
        if fd is not None:
            os.close(fd)
        os.seteuid(0)


def token_for(value, secret):
    payload = wire(value)
    return base64.urlsafe_b64encode(payload).decode() + "." + hmac.digest(secret, payload, "sha256").hex()


def token_payload(token, secret):
    body, mac = token.split(".")
    payload = base64.b64decode(body, altchars=b"-_", validate=True)
    if not hmac.compare_digest(mac, hmac.digest(secret, payload, "sha256").hex()):
        return None
    return json.loads(payload)


def status(root, handle, ino):
    kind, encoded = handle
    data = bytes.fromhex(encoded)
    saved = FileHandle(len(data), kind)
    saved.value[:len(data)] = data
    fd = libc.open_by_handle_at(root, ctypes.byref(saved), os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
    if fd < 0:
        return "DELETED" if ctypes.get_errno() == errno.ESTALE else None
    try:
        snapshot = os.fstat(fd)
        if str(snapshot.st_ino) != ino or not stat.S_ISREG(snapshot.st_mode):
            return None
        return "DELETED" if snapshot.st_nlink == 0 else "PRESENT"
    finally:
        os.close(fd)


def evaluate(root, uid, request, secret, volume):
    scope = [volume, identity(root), request["mountSource"], request["bindingId"], request["authorization"]]
    results = []
    for query in request["queries"]:
        try:
            ino = query["ino"]
            if set(query) == {"path", "ino"}:
                handle = observed_handle(root, uid, query)
                results.append(None if handle is None else token_for([scope, ino, handle], secret))
            elif set(query) == {"witness", "ino"}:
                known = token_payload(query["witness"], secret)
                results.append(status(root, known[2], ino) if known is not None and known[:2] == [scope, ino] else None)
            else:
                results.append(None)
        except (ValueError, TypeError, OSError):
            results.append(None)
    return results


def publish_response(response, private_key, output, name):
    temporary = name + ".writing"
    fd = os.open(temporary, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=output)
    try:
        with os.fdopen(fd, "w+b") as pending:
            pending.write(response)
            pending.flush()
            signed = subprocess.run(
                ["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", private_key, "-in", f"/proc/self/fd/{fd}"],
                capture_output=True, check=True, timeout=5, pass_fds=(fd,),
            ).stdout
            pending.seek(0)
            pending.truncate()
            pending.write(wire({"body": response.decode(), "signature": base64.b64encode(signed).decode()}))
            os.fchmod(fd, 0o644)
        os.rename(temporary, name, src_dir_fd=output, dst_dir_fd=output)
    finally:
        try:
            os.unlink(temporary, dir_fd=output)
        except FileNotFoundError:
            pass


def read_request(requests, uid, name):
    fd = os.open(name, FILE, dir_fd=requests)
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != uid or info.st_size > LIMIT:
            return None
        return handle.read(LIMIT + 1)


def exchange_directory(parent, name, uid):
    fd = os.open(name, DIRECTORY, dir_fd=parent)
    current = os.fstat(fd)
    if current.st_uid != uid or current.st_mode & 0o022:
        os.close(fd)
        raise ValueError("unexpected witness exchange ownership or mode")
    return fd


def same_directory(parent, name, saved):
    current = os.stat(name, dir_fd=parent, follow_symlinks=False)
    return stat.S_ISDIR(current.st_mode) and os.path.samestat(current, os.fstat(saved))


def serve(options):
    user = pwd.getpwnam(options.user)
    if user.pw_uid == 0:
        raise ValueError("a restricted Samba user is required")
    os.setgroups(os.getgrouplist(user.pw_name, user.pw_gid))
    os.setegid(user.pw_gid)
    secret = Path(options.token_secret).read_bytes()
    if len(secret) != 32:
        raise ValueError("expected a 32-byte token secret")

    root = os.open(options.root, DIRECTORY)
    filesystem = bytearray(1024)
    fcntl.ioctl(root, BTRFS_IOC_FS_INFO, filesystem, True)
    volume = bytes(filesystem[16:32]).hex()
    if os.fstat(root).st_ino != 256:
        raise ValueError("a dedicated Btrfs subvolume root is required")
    original_root = identity(root)
    root_identity = hashlib.sha256(wire([volume, original_root, options.mount_source])).hexdigest()

    # The deployment owner creates and protects the exchange before sharing it.
    exchange = exchange_directory(root, CONTROL, 0)
    requests = exchange_directory(exchange, "request", user.pw_uid)
    output = exchange_directory(exchange, "response", 0)
    fcntl.flock(output, fcntl.LOCK_EX | fcntl.LOCK_NB)

    while True:
        for name in os.listdir(requests):
            try:
                if str(uuid.UUID(name)) != name:
                    continue
            except ValueError:
                continue
            try:
                raw = read_request(requests, user.pw_uid, name)
                if raw is None or len(raw) > LIMIT:
                    continue
                body = json.loads(raw)
                if (
                    body["id"] != name or body["mountSource"] != options.mount_source
                    or str(uuid.UUID(body["bindingId"])) != body["bindingId"]
                    or type(body["authorization"]) is not int or body["authorization"] < 1
                    or not isinstance(body["queries"], list) or len(body["queries"]) > BATCH
                ):
                    continue
                current_root = os.open(options.root, DIRECTORY)
                try:
                    if os.fstat(current_root).st_dev != os.fstat(root).st_dev or identity(current_root) != original_root:
                        continue
                finally:
                    os.close(current_root)
                if not (same_directory(root, CONTROL, exchange) and same_directory(exchange, "request", requests)
                        and same_directory(exchange, "response", output)):
                    continue
                response = wire({"id": name, "requestSha256": hashlib.sha256(raw).hexdigest(),
                                 "rootIdentity": root_identity,
                                 "results": evaluate(root, user.pw_uid, body, secret, volume)})
                publish_response(response, options.private_key, output, name)
            except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError):
                # Incomplete or unauthenticated requests can never settle an object.
                pass
            finally:
                try:
                    os.unlink(name, dir_fd=requests)
                except FileNotFoundError:
                    pass
        cutoff = time.time() - 60
        for candidate in os.listdir(output):
            try:
                uuid.UUID(candidate.removesuffix(".writing"))
            except ValueError:
                continue
            if os.stat(candidate, dir_fd=output, follow_symlinks=False).st_mtime < cutoff:
                os.unlink(candidate, dir_fd=output)
        time.sleep(0.05)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("root", "user", "mount-source", "private-key", "token-secret"):
        parser.add_argument("--" + arg, required=True)
    serve(parser.parse_args())
