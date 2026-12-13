use encoding_rs::GB18030;
use nextshell_core::{NextShellError, Result};
use std::fs;
use std::net::Ipv4Addr;
use std::path::Path;

/// Pure-Rust QQWry (纯真 / ipdata.dat) binary IP geolocation database reader.
pub fn lookup_ipv4(db_path: &Path, ip: Ipv4Addr) -> Result<(String, String)> {
    let data = fs::read(db_path)?;
    lookup_ipv4_in_bytes(&data, ip)
}

pub fn lookup_ipv4_in_bytes(data: &[u8], ip: Ipv4Addr) -> Result<(String, String)> {
    if data.len() < 8 {
        return Err(NextShellError::Other("IP 数据库文件格式损坏".into()));
    }
    let first_index = read_u32_le(data, 0) as usize;
    let last_index = read_u32_le(data, 4) as usize;
    if first_index > last_index || last_index + 7 > data.len() {
        return Err(NextShellError::Other("IP 数据库索引越界".into()));
    }

    let target = u32::from(ip);
    let total_records = (last_index - first_index) / 7 + 1;
    let mut low = 0usize;
    let mut high = total_records;

    while low + 1 < high {
        let mid = low + (high - low) / 2;
        let off = first_index + mid * 7;
        let start_ip = read_u32_le(data, off);
        if target < start_ip {
            high = mid;
        } else {
            low = mid;
        }
    }

    let idx_off = first_index + low * 7;
    let record_off = read_u24_le(data, idx_off + 4) as usize;
    if record_off + 4 >= data.len() {
        return Err(NextShellError::Other("IP 记录偏移越界".into()));
    }
    let end_ip = read_u32_le(data, record_off);
    if target > end_ip {
        return Ok(("未知".into(), String::new()));
    }

    let (country, area) = read_location(data, record_off + 4);
    Ok((clean_field(&country), clean_field(&area)))
}

fn read_location(data: &[u8], offset: usize) -> (String, String) {
    if offset >= data.len() {
        return (String::new(), String::new());
    }
    match data[offset] {
        0x01 => {
            let redirect = read_u24_le(data, offset + 1) as usize;
            if redirect < data.len() && data[redirect] == 0x02 {
                let country = read_cstr(data, read_u24_le(data, redirect + 1) as usize).0;
                let area = read_area(data, redirect + 4);
                (country, area)
            } else {
                let (country, next) = read_cstr(data, redirect);
                let area = read_area(data, next);
                (country, area)
            }
        }
        0x02 => {
            let country = read_cstr(data, read_u24_le(data, offset + 1) as usize).0;
            let area = read_area(data, offset + 4);
            (country, area)
        }
        _ => {
            let (country, next) = read_cstr(data, offset);
            let area = read_area(data, next);
            (country, area)
        }
    }
}

fn read_area(data: &[u8], offset: usize) -> String {
    if offset >= data.len() {
        return String::new();
    }
    match data[offset] {
        0x00 => String::new(),
        0x01 | 0x02 => {
            let redirect = read_u24_le(data, offset + 1) as usize;
            if redirect == 0 {
                String::new()
            } else {
                read_cstr(data, redirect).0
            }
        }
        _ => read_cstr(data, offset).0,
    }
}

fn read_cstr(data: &[u8], offset: usize) -> (String, usize) {
    if offset >= data.len() {
        return (String::new(), data.len());
    }
    let mut end = offset;
    while end < data.len() && data[end] != 0 {
        end += 1;
    }
    let (decoded, _, _) = GB18030.decode(&data[offset..end]);
    (decoded.into_owned(), (end + 1).min(data.len()))
}

fn clean_field(s: &str) -> String {
    let t = s.trim();
    if t.eq_ignore_ascii_case("CZ88.NET") || t == "*" {
        String::new()
    } else {
        t.to_string()
    }
}

fn read_u32_le(data: &[u8], off: usize) -> u32 {
    if off + 4 > data.len() {
        return 0;
    }
    u32::from_le_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]])
}

fn read_u24_le(data: &[u8], off: usize) -> u32 {
    if off + 3 > data.len() {
        return 0;
    }
    u32::from_le_bytes([data[off], data[off + 1], data[off + 2], 0])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_synthetic_qqwry_database() {
        // Build a minimal valid QQWry database with 1 record: 1.1.1.0 - 1.1.1.255 => "Cloudflare" / "Anycast"
        let mut buf = Vec::new();
        buf.extend_from_slice(&[0u8; 8]); // placeholder header

        // Record at offset 8
        let rec_off = buf.len() as u32;
        buf.extend_from_slice(&u32::from(Ipv4Addr::new(1, 1, 1, 255)).to_le_bytes());
        buf.extend_from_slice(b"Cloudflare\0");
        buf.extend_from_slice(b"Anycast\0");

        // Index entry at current offset
        let idx_off = buf.len() as u32;
        buf.extend_from_slice(&u32::from(Ipv4Addr::new(1, 1, 1, 0)).to_le_bytes());
        buf.extend_from_slice(&rec_off.to_le_bytes()[..3]);

        // Patch header
        buf[0..4].copy_from_slice(&idx_off.to_le_bytes());
        buf[4..8].copy_from_slice(&idx_off.to_le_bytes());

        let (loc, isp) = lookup_ipv4_in_bytes(&buf, Ipv4Addr::new(1, 1, 1, 1)).unwrap();
        assert_eq!(loc, "Cloudflare");
        assert_eq!(isp, "Anycast");
    }
}
