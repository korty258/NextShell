"""Verify both isolated B02 NSIS candidates without launching the installers."""
from pathlib import Path
import argparse
import hashlib
import json
import lzma
import struct

ROOT = Path(__file__).resolve().parents[3]
OUT = ROOT / 'target/vm01/b02'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def records(data):
    header = data.index(b'\xef\xbe\xad\xdeNullsoftInst') + 24
    if data[header:header+5] != bytes.fromhex('5d00008000'):
        raise ValueError('unexpected NSIS compression properties')
    decoder = lzma.LZMADecompressor(format=lzma.FORMAT_RAW, filters=[
        dict(id=lzma.FILTER_LZMA1, dict_size=8388608, lc=3, lp=0, pb=2)])
    buf = decoder.decompress(data[header+5:], max_length=170_000_000)
    if not decoder.eof:
        raise ValueError('unexpected compressed size')
    pos = 0
    while pos < len(buf):
        size, = struct.unpack_from('<I', buf, pos)
        pos += 4
        if pos + size > len(buf):
            raise ValueError('invalid record size')
        yield memoryview(buf)[pos:pos+size]
        pos += size


def verify(edition, suffix, out=OUT, portable=None):
    file = out / f'NextShell_0.1.3_x64-{suffix}-setup.exe'
    data = file.read_bytes()
    exe = portable if portable is not None else (out/'cargo/release/nextshell-desktop.exe').read_bytes()
    tag = b'__TAURI_BUNDLE_TYPE_VAR_'
    expected = digest(exe.replace(tag+b'UNK', tag+b'NSS', 1))
    helper = digest((ROOT/'src-tauri/gen/nsis/release/nextshell-ipdb-installer.exe').read_bytes())
    resources = {}
    if edition == 'full':
        for name in ['ip2region.xdb', 'dbip-city-lite.mmdb']:
            source = (ROOT/'resources/ipdb'/name).read_bytes()
            resources[name] = dict(bytes=len(source), sha256=digest(source))
    payload = [dict(bytes=len(chunk), sha256=digest(chunk)) for chunk in records(data)]
    hashes = [entry['sha256'] for entry in payload if entry['bytes'] >= 150_000]
    wanted = [expected, helper] + [item['sha256'] for item in resources.values()]
    if sorted(hashes) != sorted(wanted):
        raise ValueError(f'{edition} record mismatch {hashes} vs {wanted}')
    script_path = out/f'{edition}.nsi'
    script = script_path.read_text(encoding='utf-8-sig')
    if ('Page custom PageReinstall' in script or 'Delete "$INSTDIR\\ipdb' in script
            or 'RMDir "$INSTDIR\\ipdb' in script or script.count('File /a ') != len(resources)
            or script.count('!insertmacro NextShellDatabases ') != 2
            or script.index('!insertmacro NextShellCheckLocation') > script.index('File "${MAINBINARYSRCPATH}"')):
        raise ValueError('unexpected rendered NSIS file operations')
    result = dict(file=str(file), sha256=digest(data), programSha256=expected, resources=resources,
                  helperSha256=helper, scriptSha256=digest(script_path.read_bytes()))
    if portable is not None:
        if ('!define VERSION "0.1.3"' not in script
                or '!define VERSIONWITHBUILD "0.1.3.0"' not in script
                or 'DisplayVersion" "${VERSION}"' not in script):
            raise ValueError('unexpected rendered NSIS version')
        result.update(bytes=len(data), records=payload)
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--output-dir', type=Path, help='verify the staged release, including its portable binary')
    args = parser.parse_args()
    out = args.output_dir.resolve(strict=True) if args.output_dir else OUT
    portable = None
    if args.output_dir:
        portable_file = out/'NextShell_0.1.3_x64-portable.exe'
        portable = portable_file.read_bytes()
        if portable.count(b'__TAURI_BUNDLE_TYPE_VAR_UNK') != 1:
            raise ValueError('portable must be the application before Tauri patches the NSIS bundle type')
        if portable[:2] != b'MZ' or struct.unpack_from('<H', portable, struct.unpack_from('<I', portable, 60)[0] + 4)[0] != 0x8664:
            raise ValueError('portable is not an x64 Windows executable')
    result = dict(lite=verify('lite', 'lite', out, portable), full=verify('full', 'full-ipdb', out, portable))
    if portable is not None:
        result['portable'] = dict(file=str(portable_file), sha256=digest(portable), bytes=len(portable),
                                  programSha256=digest(portable), resources={})
    print(json.dumps(result, indent=2))
