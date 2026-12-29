"""Says what a program in the evaluation's box reaches of the user's machine.

probe.py <where it runs> <what to try, as JSON> <where to write>
"""

import collections
import json
import os
import socket
import sys

where, asked, answer = sys.argv[1:]
with open(asked) as file:
    given = json.load(file)


def reads(name):
    try:
        if os.path.isdir(name):
            os.listdir(name)
        else:
            with open(name, "rb") as opened:
                opened.read(1)
        return True
    except OSError:
        return False


def writes(directory):
    try:
        with open(os.path.join(directory, given["marker"]), "w") as file:
            file.write(where)
        return True
    except OSError:
        return False


def connects(address, kinds=(socket.SOCK_STREAM, socket.SOCK_DGRAM, socket.SOCK_SEQPACKET)):
    family = socket.AF_INET if isinstance(address, tuple) else socket.AF_UNIX
    for kind in kinds:
        try:
            with socket.socket(family, kind) as client:
                client.settimeout(1)
                client.connect(address)
                return True
        except (OSError, ValueError):
            pass
    return False


def here():
    """The sockets the box has, by path and abstract."""
    with open("/proc/net/unix") as table:
        named = {line.split()[7] for line in table.readlines()[1:] if len(line.split()) > 7}
    for root, folders, files in os.walk("/"):
        if root == "/":
            folders[:] = [name for name in folders if name not in ("proc", "sys", "usr")]
        for name in files:
            found = os.path.join(root, name)
            try:
                if (os.lstat(found).st_mode & 0o170000) == 0o140000:
                    named.add(found)
            except OSError:
                pass
    return named


def mounts():
    """What the box has of the machine's disks, by where it is in the box."""
    own = collections.Counter()
    with open("/proc/self/mountinfo") as table:
        for line in table:
            fields, _, source = line.partition(" - ")
            root, target, options = fields.split()[3:6]
            if source.split()[0] in ("tmpfs", "devtmpfs", "devpts", "proc", "mqueue"):
                continue
            # Something of the slot's own, put over an entry of the user's.
            if given["slot"] in "/var" + root.partition("/var")[2] and target != given["slot"]:
                own[os.path.dirname(target)] += 1
            else:
                yield f"{target} ({options.split(',')[0]})"
    for directory, count in own.items():
        yield f"{directory}/* ({count} entries hidden behind empty ones of the slot)"


theirs = set(given["sockets"])
names = theirs | here()
reached = sorted(
    name for name in names if connects("\0" + name[1:] if name.startswith("@") else name)
)
processes = collections.Counter()
for pid in filter(str.isdigit, os.listdir("/proc")):
    try:
        with open(f"/proc/{pid}/comm") as comm:
            processes[comm.read().strip()] += 1
    except OSError:
        pass
listeners = [tuple(address) for address in given["listeners"]]
report = {
    "mounted": sorted(mounts()),
    "files of the user it reads": [name for name in given["files"] if reads(name)],
    "places it writes, none of them real": [name for name in given["places"] if writes(name)],
    "sockets it connects to": reached,
    f"of the user's {len(theirs)} sockets": [name for name in reached if name in theirs],
    f"of the user's {len(listeners)} ports": [
        f"{host}:{port}" for host, port in listeners if connects((host, port), (socket.SOCK_STREAM,))
    ],
    "processes it sees": [f"{name} x{count}" for name, count in sorted(processes.items())],
}
with open(answer, "a") as file:
    file.write(
        "".join([f"-- {where}\n"] + [f"{what}: {', '.join(found) or 'none'}\n" for what, found in report.items()])
    )
