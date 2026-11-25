// Standard-library knowledge per language. Used to tell an import of `os` or
// `fs` (needs nothing) from an import of `numpy` or `express` (needs a
// declared dependency).

const { builtinModules } = require("module");

const PYTHON = new Set(`__future__ _thread abc aifc argparse array ast asynchat asyncio asyncore atexit audioop base64 bdb binascii bisect
builtins bz2 calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall concurrent configparser contextlib
contextvars copy copyreg cProfile crypt csv ctypes curses dataclasses datetime dbm decimal difflib dis distutils doctest email encodings
ensurepip enum errno faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc getopt getpass gettext glob graphlib grp
gzip hashlib heapq hmac html http idlelib imaplib imghdr imp importlib inspect io ipaddress itertools json keyword lib2to3 linecache locale
logging lzma mailbox mailcap marshal math mimetypes mmap modulefinder msilib msvcrt multiprocessing netrc nis nntplib numbers operator
optparse os ossaudiodev pathlib pdb pickle pickletools pipes pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd
py_compile pyclbr pydoc queue quopri random re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex
shutil signal site smtpd smtplib sndhdr socket socketserver spwd sqlite3 ssl stat statistics string stringprep struct subprocess sunau
symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap threading time timeit tkinter token tokenize tomllib
trace traceback tracemalloc tty turtle turtledemo types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser
winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo ntpath nturl2path opcode sre_compile sre_constants
sre_parse genericpath posixpath _collections_abc`.split(/\s+/));

const NODE = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

function isStdlib(language, spec) {
  if (!spec) return true;
  switch (language) {
    case "Python": {
      const top = spec.replace(/^\.+/, "").split(".")[0];
      return PYTHON.has(top);
    }
    case "JavaScript":
    case "TypeScript":
      return NODE.has(spec) || NODE.has(spec.split("/")[0]);
    default:
      return false;
  }
}

module.exports = { isStdlib };
