"""Read the four v0.1.x solid NSIS payloads in memory. No executable is launched."""
import hashlib
import json
import lzma
import pathlib
import struct


def compare(exe, portable):
    """Classify differences without excluding any bytes from the release hashes."""
    if len(exe) != len(portable):
        raise ValueError("unexpected image length")
    changes = {i for i, (a, b) in enumerate(zip(exe, portable)) if a != b}
    groups = {}

    def mark(label, offset, size):
        selected = changes.intersection(range(offset, offset + size))
        if selected:
            groups[label] = sorted(selected)
            changes.difference_update(selected)

    tag = b'__TAURI_BUNDLE_TYPE_VAR_'
    pos = portable.index(tag + b'UNK') + len(tag)
    if exe[pos:pos+3] == b'NSS':
        mark('TAURI_BUNDLE_TYPE_UNK_to_NSS', pos, 3)
    pe = struct.unpack_from('<I', exe, 60)[0]
    assert exe[pe:pe+4] == b'PE\0\0'
    mark('coffTime', pe + 8, 4)
    sections = struct.unpack_from('<H', exe, pe + 6)[0]
    optional = pe + 24
    assert struct.unpack_from('<H', exe, optional)[0] == 0x20b
    debug, length = struct.unpack_from('<II', exe, optional + 112 + 6*8)
    table = optional + struct.unpack_from('<H', exe, pe + 20)[0]
    for i in range(sections):
        rva, size, offset = struct.unpack_from('<III', exe, table + i*40 + 12)
        if rva <= debug < rva + size:
            start = offset + debug - rva
            for entry in range(start, start + length, 28):
                mark('debugTime' + str((entry-start)//28), entry+4, 4)
                ptr = struct.unpack_from('<I', exe, entry+24)[0]
                if exe[ptr:ptr+4] == b'RSDS':
                    mark('codeViewId', ptr+4, 16)
    return dict(portable=hashlib.sha256(portable).hexdigest(), offsets=groups, unclassified=len(changes))


root = pathlib.Path(__file__).resolve().parents[3]
out = {}
for f in sorted((root/'dist-release').glob('NextShell_0.1.[12]_x64-*-setup.exe')):
    data = f.read_bytes()
    header = data.index(b'\xef\xbe\xad\xdeNullsoftInst') + 24
    if data[header:header+5] != bytes.fromhex('5d00008000'):
        raise ValueError('unexpected NSIS compression properties')
    decoder = lzma.LZMADecompressor(format=lzma.FORMAT_RAW, filters=[
        dict(id=lzma.FILTER_LZMA1, dict_size=8388608, lc=3, lp=0, pb=2)])
    buf = decoder.decompress(data[header+5:], max_length=170_000_000)
    if not decoder.eof:
        raise ValueError('unexpected compressed size')
    pos = 0
    records = []
    while pos < len(buf):
        size, = struct.unpack_from('<I', buf, pos)
        pos += 4
        if pos + size > len(buf):
            raise ValueError('invalid record size')
        if size > 1_000_000:
            part = memoryview(buf)[pos:pos+size]
            records.append(dict(bytes=size, pe=part[:2] == b'MZ', sha256=hashlib.sha256(part).hexdigest()))
            if records[-1]['pe']:
                portable = f.with_name(f.name.split('_x64-')[0] + '_x64-portable.exe')
                records[-1]['comparison'] = compare(part, portable.read_bytes())
            del part
        pos += size
    out[f.name] = dict(installer=hashlib.sha256(data).hexdigest(), largeRecords=records)
    del buf
print(json.dumps(out, indent=2))
