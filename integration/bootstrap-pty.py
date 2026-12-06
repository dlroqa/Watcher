"""Drive the interactive bootstrap with synthetic CI credentials."""
import errno
import os
import pty
import select
import signal
import sys
import time

pid, fd = pty.fork()
if pid == 0:
    os.execvp('docker', ['docker', 'compose', '-p', 'watcher-host-check', '-f', 'compose.single-host.yaml', 'run', '--rm', '--build', 'watcher', 'node', 'server/bootstrap-admin.mjs'])

buffer = b''
state = 0
status = None
try:
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        ready, _, _ = select.select([fd], [], [], 0.2)
        if ready:
            try:
                chunk = os.read(fd, 4096)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                chunk = b''
            buffer = (buffer + chunk)[-8192:]
            if state == 0 and b'Administrator username:' in buffer:
                os.write(fd, b'ciadmin\n')
                state = 1
            if state == 1 and b'Administrator password (input hidden):' in buffer:
                os.write(fd, b'synthetic-ci-password\n')
                state = 2
        exited, result = os.waitpid(pid, os.WNOHANG)
        if exited:
            status = result
            break
    if status is None:
        raise RuntimeError('Bootstrap timed out')
    if not os.WIFEXITED(status) or os.WEXITSTATUS(status) != 0 or state != 2 or b'Administrator created.' not in buffer:
        raise RuntimeError('Interactive bootstrap did not complete successfully')
    print('Interactive administrator bootstrap passed.')
finally:
    os.close(fd)
    if status is None:
        os.kill(pid, signal.SIGTERM)
        os.waitpid(pid, 0)
