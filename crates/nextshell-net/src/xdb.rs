use nextshell_core::{NextShellError, Result};
use std::fs;
use std::net::Ipv4Addr;
use std::path::Path;

const HEADER_INFO_LENGTH: usize = 256;
const VECTOR_INDEX_COLS: usize = 256;
const VECTOR_INDEX_SIZE: usize = 8;
const SEGMENT_INDEX_SIZE: usize = 14;

/// Pure-Rust ip2region v2 (.xdb) IPv4 database reader (zero external dependencies).
pub fn lookup_ipv4(db_path: &Path, ip: Ipv4Addr) -> Result<(String, String)> {
    let data = fs::read(db_path)?;
    lookup_ipv4_in_bytes(&data, ip)
}

pub fn lookup_ipv4_in_bytes(data: &[u8], ip: Ipv4Addr) -> Result<(String, String)> {
    let min_len = HEADER_INFO_LENGTH + VECTOR_INDEX_COLS * VECTOR_INDEX_COLS * VECTOR_INDEX_SIZE;
    if data.len() < min_len {
        return Err(NextShellError::Other("ip2region .xdb 文件不完整或格式无效".into()));
    }

    let octets = ip.octets();
    let il0 = octets[0] as usize;
    let il1 = octets[1] as usize;
    let vec_idx = HEADER_INFO_LENGTH + (il0 * VECTOR_INDEX_COLS + il1) * VECTOR_INDEX_SIZE;

    let s_ptr = read_u32_le(data, vec_idx) as usize;
    let e_ptr = read_u32_le(data, vec_idx + 4) as usize;
    if s_ptr == 0 || e_ptr < s_ptr || e_ptr + SEGMENT_INDEX_SIZE > data.len() {
        return Ok(("未知".into(), String::new()));
    }

    let ip_u32 = u32::from(ip);
    let mut low: isize = 0;
    let mut high: isize = ((e_ptr - s_ptr) / SEGMENT_INDEX_SIZE) as isize;

    while low <= high {
        let mid = (low + high) >> 1;
        let p = s_ptr + (mid as usize) * SEGMENT_INDEX_SIZE;
        let sip = read_u32_le(data, p);
        if ip_u32 < sip {
            high = mid - 1;
        } else {
            let eip = read_u32_le(data, p + 4);
            if ip_u32 > eip {
                low = mid + 1;
            } else {
                let data_len = read_u16_le(data, p + 8) as usize;
                let data_ptr = read_u32_le(data, p + 10) as usize;
                if data_ptr + data_len > data.len() {
                    return Err(NextShellError::Other(".xdb 数据段偏移越界".into()));
                }
                let raw = String::from_utf8_lossy(&data[data_ptr..data_ptr + data_len]);
                return Ok(parse_xdb_region(&raw));
            }
        }
    }

    Ok(("未知".into(), String::new()))
}

/// Parses both ip2region v2 ("Country|0|Province|City|ISP")
/// and v3 ("Country|Province|City|ISP|ISO") formats cleanly.
fn parse_xdb_region(raw: &str) -> (String, String) {
    let parts: Vec<&str> = raw.split('|').map(str::trim).collect();
    if parts.len() >= 5 {
        let is_v3_iso = parts[4].len() == 2 && parts[4].chars().all(|c| c.is_ascii_uppercase());
        let (loc_candidates, isp_raw) = if is_v3_iso && parts[1] != "0" {
            ([parts[0], parts[1], parts[2]], parts[3])
        } else if is_v3_iso {
            ([parts[0], parts[2], ""], parts[3])
        } else {
            ([parts[0], parts[2], parts[3]], parts[4])
        };

        let mut loc_parts = Vec::new();
        for p in loc_candidates {
            if !p.is_empty() && p != "0" && !loc_parts.contains(&p) {
                loc_parts.push(p);
            }
        }
        let isp = if isp_raw == "0" { "" } else { isp_raw };
        (loc_parts.join(" "), isp.to_string())
    } else {
        (raw.trim().to_string(), String::new())
    }
}

fn read_u32_le(data: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([data[off], data[off + 1], data[off + 2], data[off + 3]])
}

fn read_u16_le(data: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([data[off], data[off + 1]])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_synthetic_xdb_database() {
        let vec_size = VECTOR_INDEX_COLS * VECTOR_INDEX_COLS * VECTOR_INDEX_SIZE;
        let mut buf = vec![0u8; HEADER_INFO_LENGTH + vec_size];

        // Put region string after vector index
        let region_bytes = "中国|0|浙江省|杭州市|阿里云".as_bytes();
        let data_ptr = buf.len() as u32;
        buf.extend_from_slice(region_bytes);

        // Put 1 segment entry for 223.5.0.0 - 223.5.255.255
        let seg_ptr = buf.len() as u32;
        buf.extend_from_slice(&u32::from(Ipv4Addr::new(223, 5, 0, 0)).to_le_bytes());
        buf.extend_from_slice(&u32::from(Ipv4Addr::new(223, 5, 255, 255)).to_le_bytes());
        buf.extend_from_slice(&(region_bytes.len() as u16).to_le_bytes());
        buf.extend_from_slice(&data_ptr.to_le_bytes());

        // Patch vector index for (223, 5)
        let vi = HEADER_INFO_LENGTH + (223 * VECTOR_INDEX_COLS + 5) * VECTOR_INDEX_SIZE;
        buf[vi..vi + 4].copy_from_slice(&seg_ptr.to_le_bytes());
        buf[vi + 4..vi + 8].copy_from_slice(&seg_ptr.to_le_bytes());

        let (loc, isp) = lookup_ipv4_in_bytes(&buf, Ipv4Addr::new(223, 5, 5, 5)).unwrap();
        assert_eq!(loc, "中国 浙江省 杭州市");
        assert_eq!(isp, "阿里云");
    }
}
