#!/usr/bin/env python3
"""
ESP32-C5-Touch-LCD-3.5 串口 -> 浏览器 桥接服务（仅用 Python 标准库）

板子固件通过 USB Serial/JTAG 打印：
    [onboard_35] imu accel g -0.08 -0.03 0.99 |a| 1.00  gyro dps -1.9 0.7 -1.0
本脚本只转发含 imu accel 的行，避免 rtc / 温度等日志污染控制数据。

启动：  python3 serial_bridge.py
然后浏览器打开 http://127.0.0.1:8765/  （游戏页会自动连 ws://127.0.0.1:8765/ws）

也可只用其中一路：
    GET /             游戏页面（自动连接）
    GET /imu          最近一帧已解析的 JSON（供 HTTP 轮询通道使用）
    GET /status       串口状态、帧计数、最近一行、板端方向符号
    GET /dir?x=..&y=..&swap=..   把方向符号写成 DIR 命令发回板子（屏幕小飞机同步）
    WS  /ws           每读到一帧就把原始行推给浏览器
"""
import os
import sys
import json
import time
import base64
import hashlib
import select
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("IMU_BRIDGE_PORT", "8765"))
DEV = os.environ.get("IMU_SERIAL_DEV", "/dev/cu.usbmodem21401")
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

state = {
    "device": DEV,
    "connected": False,
    "frames": 0,
    "last_line": "",
    "last_update": 0,
    "imu": {"ax": 0, "ay": 0, "az": 1, "gx": 0, "gy": 0, "gz": 0},
    "error": "",
    "dir": {"x": 1, "y": 1, "swap": 0},
    "dir_echo": "",        # 板子收到 DIR 命令后的回显，用于确认两端同步
}
clients = set()
clients_lock = threading.Lock()
ser_fd = None          # 串口以 O_RDWR 打开，供 /dir 写回板子


def parse_line(line):
    """解析 [onboard_35] imu accel g A B C |a| M  gyro dps X Y Z"""
    if "imu accel" not in line or "gyro dps" not in line:
        return None
    try:
        acc_part = line.split("accel g", 1)[1].split("|a|", 1)[0].strip().split()
        gyro_part = line.split("gyro dps", 1)[1].strip().split()
        vals = [float(x) for x in (acc_part + gyro_part)[:6]]
        if len(vals) < 6:
            return None
        return dict(zip(["ax", "ay", "az", "gx", "gy", "gz"], vals))
    except (ValueError, IndexError):
        return None


def ws_text(sock, text):
    payload = text.encode("utf-8")
    n = len(payload)
    head = bytearray([0x81])
    if n < 126:
        head.append(n)
    elif n < 65536:
        head.append(126)
        head += n.to_bytes(2, "big")
    else:
        head.append(127)
        head += n.to_bytes(8, "big")
    sock.sendall(bytes(head) + payload)


def broadcast(line):
    dead = []
    with clients_lock:
        snapshot = list(clients)
    for c in snapshot:
        try:
            ws_text(c, line)
        except OSError:
            dead.append(c)
    if dead:
        with clients_lock:
            for c in dead:
                clients.discard(c)


def serial_loop():
    """读串口 -> 更新状态 -> 广播（自动重连，拔插 USB 不需要重启服务）"""
    global ser_fd
    while True:
        try:
            fd = os.open(DEV, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
            ser_fd = fd
            state["connected"] = True
            state["error"] = ""
            buf = b""
            while True:
                r, _, _ = select.select([fd], [], [], 0.25)
                if not r:
                    continue
                try:
                    chunk = os.read(fd, 8192)
                except OSError as e:
                    raise e
                if not chunk:
                    continue
                buf += chunk
                while b"\n" in buf:
                    raw, buf = buf.split(b"\n", 1)
                    line = raw.decode("utf-8", "replace").strip()
                    if "imu accel" not in line:
                        if line.startswith("[onboard_35] dir "):
                            state["dir_echo"] = line
                        continue
                    imu = parse_line(line)
                    if not imu:
                        continue
                    state["frames"] += 1
                    state["last_line"] = line
                    state["last_update"] = time.time()
                    state["imu"] = imu
                    broadcast(json.dumps(imu, ensure_ascii=False))
        except OSError as e:
            state["connected"] = False
            state["error"] = str(e)
        finally:
            ser_fd = None
            try:
                os.close(fd)
            except (OSError, UnboundLocalError):
                pass
        time.sleep(1.5)


def send_dir(x, y, swap):
    """把方向符号写成一行 DIR 命令发给板子固件；固件收到后更新屏幕飞机方向"""
    if ser_fd is None:
        return False, "串口未连接"
    x = 1 if int(x) >= 0 else -1
    y = 1 if int(y) >= 0 else -1
    swap = 1 if int(swap) else 0
    try:
        os.write(ser_fd, ("DIR %d %d %d\n" % (x, y, swap)).encode("ascii"))
        state["dir"] = {"x": x, "y": y, "swap": swap}
        return True, ""
    except (OSError, ValueError, TypeError) as e:
        return False, str(e)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "*")

    def _json(self, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _html(self):
        try:
            with open(os.path.join(HERE, "index.html"), "rb") as f:
                body = f.read()
        except OSError as e:
            body = ("<h1>index.html not found</h1>" + str(e)).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        parts = self.path.split("?", 1)
        path = parts[0]
        query = parts[1] if len(parts) > 1 else ""
        if path == "/dir":
            q = dict(kv.split("=", 1) for kv in query.split("&") if "=" in kv)
            ok, err = send_dir(q.get("x", 1), q.get("y", 1), q.get("swap", 0))
            self._json({"ok": ok, "error": err, "dir": state["dir"]})
            return
        if path == "/imu":
            self._json(state["imu"])
            return
        if path == "/status":
            s = dict(state)
            s["age_ms"] = int((time.time() - state["last_update"]) * 1000) if state["last_update"] else -1
            self._json(s)
            return
        if path == "/ws":
            self._upgrade()
            return
        self._html()

    def _upgrade(self):
        key = self.headers.get("Sec-WebSocket-Key", "")
        if not key:
            self.send_error(400, "Missing Sec-WebSocket-Key")
            return
        accept = base64.b64encode(
            hashlib.sha1((key + GUID).encode("ascii")).digest()
        ).decode("ascii")
        try:
            self.send_response(101, "Switching Protocols")
            self.send_header("Upgrade", "websocket")
            self.send_header("Connection", "Upgrade")
            self.send_header("Sec-WebSocket-Accept", accept)
            self.end_headers()
        except (BrokenPipeError, ConnectionResetError):
            return
        sock = self.connection
        sock.settimeout(1.0)
        with clients_lock:
            clients.add(sock)
        try:
            while True:
                try:
                    data = sock.recv(1024)
                except socket.timeout:
                    continue
                if not data:
                    break
                if data and (data[0] & 0x0F) == 8:  # close frame
                    break
        except OSError:
            pass
        finally:
            with clients_lock:
                clients.discard(sock)
            try:
                sock.close()
            except OSError:
                pass


def main():
    t = threading.Thread(target=serial_loop, daemon=True)
    t.start()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    srv.daemon_threads = True
    print("serial bridge: http://127.0.0.1:%d/   device=%s" % (PORT, DEV), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
