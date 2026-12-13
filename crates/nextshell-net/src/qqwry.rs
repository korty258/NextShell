use encoding_rs::GB18030;
use nextshell_core::{NextShellError, Result};
use std::fs;
use std::net::Ipv4Addr;
use std::path::Path;

const MAX_REDIRECT_DEPTH: u8 = 4;

/// Pure-Rust QQWry (纯真 / ipdata.dat) binary IP geolocation database reader.
pub fn lookup_ipv4(db_path: &Path, ip: Ipv4Addr) -> Result<(String, String)> {
    let data = fs::read(db_path)?;
    lookup_ipv4_in_bytes(&data, ip)
}

pub fn lookup_ipv4_in_bytes(data: &[u8], ip: Ipv4Addr) -> Result<(String, String)> {
    if data.len() < 8 {
        return Err(NextShellError::Other("IP 数据库文件格式损坏".into()));
    }
    let first_index = read_u32_le(data, 0)? as usize;
    let last_index = read_u32_le(data, 4)? as usize;
    let Some(last_end) = last_index.checked_add(7) else {
        return Err(NextShellError::Other("IP 数据库索引偏移溢出".into()));
    };
    if first_index > last_index || last_end > data.len() {
        return Err(NextShellError::Other("IP 数据库索引越界".into()));
    }

    let target = u32::from(ip);
    let total_records = (last_index - first_index) / 7 + 1;
    let mut low = 0usize;
    let mut high = total_records;

    while low + 1 < high {
        let mid = low + (high - low) / 2;
        let off = first_index
            .checked_add(mid.saturating_mul(7))
            .ok_or_else(|| NextShellError::Other("IP 数据库索引溢出".into()))?;
        let start_ip = read_u32_le(data, off)?;
        if target < start_ip {
            high = mid;
        } else {
            low = mid;
        }
    }

    let idx_off = first_index
        .checked_add(low.saturating_mul(7))
        .ok_or_else(|| NextShellError::Other("IP 数据库索引溢出".into()))?;
    let record_off = read_u24_le(data, idx_off + 4)? as usize;
    let Some(loc_off) = record_off.checked_add(4) else {
        return Err(NextShellError::Other("IP 记录偏移溢出".into()));
    };
    if loc_off > data.len() {
        return Err(NextShellError::Other("IP 记录偏移越界".into()));
    }
    let end_ip = read_u32_le(data, record_off)?;
    if target > end_ip {
        return Ok(("未知".into(), String::new()));
    }

    let (country, area) = read_location(data, loc_off, 0);
    Ok((clean_field(&country), clean_field(&area)))
}

fn read_location(data: &[u8], offset: usize, depth: u8) -> (String, String) {
    if depth >= MAX_REDIRECT_DEPTH || offset >= data.len() {
        return (String::new(), String::new());
    }
    match data[offset] {
        0x01 => {
            let Some(redirect) = offset
                .checked_add(1)
                .and_then(|o| read_u24_le(data, o).ok())
                .map(|v| v as usize)
            else {
                return (String::new(), String::new());
            };
            if redirect < data.len() && data[redirect] == 0x02 {
                let country_off = redirect
                    .checked_add(1)
                    .and_then(|o| read_u24_le(data, o).ok())
                    .map(|v| v as usize)
                    .unwrap_or(data.len());
                let country = read_cstr(data, country_off).0;
                let area = redirect
                    .checked_add(4)
                    .map(|o| read_area(data, o, depth + 1))
                    .unwrap_or_default();
                (country, area)
            } else if redirect < data.len() && data[redirect] == 0x01 {
                read_location(data, redirect, depth + 1)
            } else {
                let (country, next) = read_cstr(data, redirect);
                let area = read_area(data, next, depth + 1);
                (country, area)
            }
        }
        0x02 => {
            let country_off = offset
                .checked_add(1)
                .and_then(|o| read_u24_le(data, o).ok())
                .map(|v| v as usize)
                .unwrap_or(data.len());
            let country = read_cstr(data, country_off).0;
            let area = offset
                .checked_add(4)
                .map(|o| read_area(data, o, depth + 1))
                .unwrap_or_default();
            (country, area)
        }
        _ => {
            let (country, next) = read_cstr(data, offset);
            let area = read_area(data, next, depth + 1);
            (country, area)
        }
    }
}

fn read_area(data: &[u8], offset: usize, depth: u8) -> String {
    if depth >= MAX_REDIRECT_DEPTH || offset >= data.len() {
        return String::new();
    }
    match data[offset] {
        0x00 => String::new(),
        0x01 | 0x02 => {
            let Some(redirect) = offset
                .checked_add(1)
                .and_then(|o| read_u24_le(data, o).ok())
                .map(|v| v as usize)
            else {
                return String::new();
            };
            if redirect == 0 || redirect >= data.len() {
                String::new()
            } else if matches!(data[redirect], 0x01 | 0x02) {
                read_area(data, redirect, depth + 1)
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
    (decoded.into_owned(), end.saturating_add(1).min(data.len()))
}

fn clean_field(s: &str) -> String {
    let t = s.trim();
    if t.eq_ignore_ascii_case("CZ88.NET") || t == "*" {
        String::new()
    } else {
        t.to_string()
    }
}

fn read_u32_le(data: &[u8], off: usize) -> Result<u32> {
    let end = off
        .checked_add(4)
        .ok_or_else(|| NextShellError::Other("IP 数据库偏移溢出".into()))?;
    let slice = data
        .get(off..end)
        .ok_or_else(|| NextShellError::Other("IP 数据库读取越界".into()))?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_u24_le(data: &[u8], off: usize) -> Result<u32> {
    let end = off
        .checked_add(3)
        .ok_or_else(|| NextShellError::Other("IP 数据库偏移溢出".into()))?;
    let slice = data
        .get(off..end)
        .ok_or_else(|| NextShellError::Other("IP 数据库读取越界".into()))?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], 0]))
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

    #[test]
    fn handles_corrupted_and_cyclic_qqwry_without_panic() {
        assert!(lookup_ipv4_in_bytes(&[0u8; 4], Ipv4Addr::new(1, 1, 1, 1)).is_err());

        // Self-redirecting 0x01 loop at offset 12
        let mut buf = vec![0u8; 8];
        let rec_off = buf.len() as u32; // 8
        buf.extend_from_slice(&u32::from(Ipv4Addr::new(255, 255, 255, 255)).to_le_bytes());
        let loc_off = buf.len() as u32; // 12
        buf.push(0x01);
        buf.extend_from_slice(&loc_off.to_le_bytes()[..3]);
        let idx_off = buf.len() as u32;
        buf.extend_from_slice(&u32::from(Ipv4Addr::new(0, 0, 0, 0)).to_le_bytes());
        buf.extend_from_slice(&rec_off.to_le_bytes()[..3]);
        buf[0..4].copy_from_slice(&idx_off.to_le_bytes());
        buf[4..8].copy_from_slice(&idx_off.to_le_bytes());

        let (loc, isp) = lookup_ipv4_in_bytes(&buf, Ipv4Addr::new(1, 1, 1, 1)).unwrap();
        assert!(loc.is_empty() && isp.is_empty());
    }
}
