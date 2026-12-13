pub mod mmdb;
pub mod qqwry;
pub mod xdb;

use nextshell_core::{
    IpDbLookupEntry, IpGeoResult, NextShellError, PortScanResult, Result, TcpingSample,
};
use std::collections::{BTreeSet, HashMap};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::net::{lookup_host, TcpStream};
use tokio::sync::Semaphore;

const MAX_PORT_SCAN_COUNT: usize = 1024;
const MAX_CACHED_IPDBS: usize = 8;

#[derive(Clone, PartialEq, Eq)]
struct FileStamp {
    len: u64,
    modified_ns: u128,
}

#[derive(Clone)]
enum CachedDbData {
    RawBytes(Arc<Vec<u8>>),
    Mmdb(Arc<maxminddb::Reader<Vec<u8>>>),
}

struct CachedIpDb {
    stamp: FileStamp,
    data: CachedDbData,
}

static IPDB_CACHE: OnceLock<Mutex<HashMap<PathBuf, CachedIpDb>>> = OnceLock::new();

fn ipdb_cache() -> &'static Mutex<HashMap<PathBuf, CachedIpDb>> {
    IPDB_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn file_stamp(path: &Path) -> Result<FileStamp> {
    let meta = std::fs::metadata(path)?;
    let modified_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Ok(FileStamp {
        len: meta.len(),
        modified_ns,
    })
}

fn load_cached_db(path: &Path, format: &str) -> Result<CachedDbData> {
    let stamp = file_stamp(path)?;
    if let Ok(cache) = ipdb_cache().lock() {
        if let Some(entry) = cache.get(path) {
            if entry.stamp == stamp {
                return Ok(entry.data.clone());
            }
        }
    }

    let data = if format == "mmdb" {
        CachedDbData::Mmdb(Arc::new(mmdb::open_reader(path)?))
    } else {
        CachedDbData::RawBytes(Arc::new(std::fs::read(path)?))
    };

    if let Ok(mut cache) = ipdb_cache().lock() {
        if cache.len() >= MAX_CACHED_IPDBS && !cache.contains_key(path) {
            cache.clear();
        }
        cache.insert(
            path.to_path_buf(),
            CachedIpDb {
                stamp,
                data: data.clone(),
            },
        );
    }

    Ok(data)
}

/// Normalizes user-entered targets such as `https://example.com:8443/path`,
/// `[2001:db8::1]:22`, `user@10.0.0.1`, or `1.1.1.1:443` down to a bare host/IP.
pub fn normalize_target_host(raw: &str) -> String {
    let mut s = raw.trim();
    for scheme in ["https://", "http://", "ssh://", "tcp://"] {
        if s.len() >= scheme.len() && s[..scheme.len()].eq_ignore_ascii_case(scheme) {
            s = &s[scheme.len()..];
            break;
        }
    }
    if let Some((before_delim, _)) = s.split_once(['/', '?', '#']) {
        s = before_delim;
    }
    if let Some((_, after_at)) = s.rsplit_once('@') {
        s = after_at;
    }
    s = s.trim();

    if let Some(rest) = s.strip_prefix('[') {
        if let Some((inside, _)) = rest.split_once(']') {
            return inside.trim().to_string();
        }
    }

    if s.parse::<IpAddr>().is_ok() {
        return s.to_string();
    }

    if let Some((host_part, port_part)) = s.rsplit_once(':') {
        if !host_part.contains(':') && port_part.parse::<u16>().is_ok() {
            return host_part.trim().to_string();
        }
    }

    s.to_string()
}

pub fn format_host_port(host: &str, port: u16) -> String {
    let clean = host.trim().trim_start_matches('[').trim_end_matches(']');
    if clean.parse::<std::net::Ipv6Addr>().is_ok() {
        format!("[{clean}]:{port}")
    } else {
        format!("{clean}:{port}")
    }
}

pub fn service_name_for_port(port: u16) -> &'static str {
    match port {
        21 => "FTP",
        22 => "SSH",
        23 => "Telnet",
        25 => "SMTP",
        53 => "DNS",
        80 => "HTTP",
        110 => "POP3",
        143 => "IMAP",
        443 => "HTTPS",
        445 => "SMB",
        465 => "SMTPS",
        587 => "Submission",
        1433 => "MSSQL",
        1521 => "Oracle",
        2375 => "Docker",
        2376 => "Docker TLS",
        3000 => "Dev/Node",
        3306 => "MySQL",
        3389 => "RDP",
        5432 => "PostgreSQL",
        5672 => "RabbitMQ",
        5900 => "VNC",
        6379 => "Redis",
        6443 => "K8s API",
        8000 => "HTTP Alt",
        8080 => "HTTP Proxy",
        8443 => "HTTPS Alt",
        8888 => "HTTP Alt",
        9000 => "PHP-FPM/MinIO",
        9090 => "Prometheus",
        9200 => "Elasticsearch",
        27017 => "MongoDB",
        _ => "Unknown",
    }
}

pub async fn tcping_once(host: &str, port: u16, seq: u32, timeout_ms: u64) -> TcpingSample {
    let clean_host = normalize_target_host(host);
    if clean_host.is_empty() {
        return TcpingSample {
            seq,
            host: host.to_string(),
            port,
            resolved_ip: None,
            reachable: false,
            rtt_ms: None,
            error: Some("目标主机不能为空".into()),
        };
    }

    let addr_str = format_host_port(&clean_host, port);
    let resolved_ip = match lookup_host(&addr_str).await {
        Ok(mut iter) => iter.next().map(|s| s.ip().to_string()),
        Err(e) => {
            return TcpingSample {
                seq,
                host: clean_host,
                port,
                resolved_ip: None,
                reachable: false,
                rtt_ms: None,
                error: Some(format!("DNS 解析失败: {e}")),
            };
        }
    };

    let target = match &resolved_ip {
        Some(ip) => format_host_port(ip, port),
        None => addr_str,
    };

    let start = Instant::now();
    match tokio::time::timeout(
        Duration::from_millis(timeout_ms.clamp(200, 10000)),
        TcpStream::connect(&target),
    )
    .await
    {
        Ok(Ok(_stream)) => TcpingSample {
            seq,
            host: clean_host,
            port,
            resolved_ip,
            reachable: true,
            rtt_ms: Some((start.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0),
            error: None,
        },
        Ok(Err(e)) => TcpingSample {
            seq,
            host: clean_host,
            port,
            resolved_ip,
            reachable: false,
            rtt_ms: None,
            error: Some(e.to_string()),
        },
        Err(_) => TcpingSample {
            seq,
            host: clean_host,
            port,
            resolved_ip,
            reachable: false,
            rtt_ms: None,
            error: Some("连接超时".into()),
        },
    }
}

pub async fn scan_ports(host: &str, ports: Vec<u16>, timeout_ms: u64) -> Result<Vec<PortScanResult>> {
    let clean_host = normalize_target_host(host);
    if clean_host.is_empty() {
        return Err(NextShellError::Other("目标主机不能为空".into()));
    }

    let unique_ports: Vec<u16> = ports
        .into_iter()
        .filter(|p| *p > 0)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    if unique_ports.is_empty() {
        return Err(NextShellError::Other("请提供至少一个有效端口 (1-65535)".into()));
    }
    if unique_ports.len() > MAX_PORT_SCAN_COUNT {
        return Err(NextShellError::Other(format!(
            "单次最多扫描 {MAX_PORT_SCAN_COUNT} 个端口（当前 {} 个），请缩小范围",
            unique_ports.len()
        )));
    }

    let resolved_ip = lookup_host(format_host_port(&clean_host, 80))
        .await
        .map_err(|e| NextShellError::Other(format!("DNS 解析失败: {e}")))?
        .next()
        .map(|s| s.ip().to_string())
        .ok_or_else(|| NextShellError::Other(format!("无法解析主机 {clean_host}")))?;

    let sem = Arc::new(Semaphore::new(64));
    let timeout = Duration::from_millis(timeout_ms.clamp(200, 5000));
    let mut handles = Vec::with_capacity(unique_ports.len());

    for port in unique_ports {
        let sem = sem.clone();
        let ip = resolved_ip.clone();
        handles.push(tokio::spawn(async move {
            let _permit = sem.acquire_owned().await.ok();
            let start = Instant::now();
            let target = format_host_port(&ip, port);
            let (open, rtt_ms) =
                match tokio::time::timeout(timeout, TcpStream::connect(&target)).await {
                    Ok(Ok(_)) => (
                        true,
                        Some((start.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0),
                    ),
                    _ => (false, None),
                };
            PortScanResult {
                port,
                open,
                rtt_ms,
                service: service_name_for_port(port).to_string(),
            }
        }));
    }

    let mut results = Vec::with_capacity(handles.len());
    for h in handles {
        if let Ok(r) = h.await {
            results.push(r);
        }
    }
    results.sort_by_key(|r| r.port);
    Ok(results)
}

fn decode_console_line(raw: &[u8]) -> String {
    #[cfg(windows)]
    {
        match std::str::from_utf8(raw) {
            Ok(s) => s.to_string(),
            Err(_) => encoding_rs::GB18030.decode(raw).0.into_owned(),
        }
    }
    #[cfg(not(windows))]
    {
        String::from_utf8_lossy(raw).into_owned()
    }
}

pub async fn run_system_ping_stream<F>(host: &str, count: u8, mut on_line: F) -> Result<()>
where
    F: FnMut(String),
{
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::sync::mpsc;

    let clean = normalize_target_host(host);
    if clean.is_empty()
        || !clean
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':'))
    {
        return Err(NextShellError::Other("主机名或 IP 格式不合法".into()));
    }
    let count_str = count.clamp(1, 10).to_string();

    let mut cmd = tokio::process::Command::new("ping");
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.args(["-n", &count_str, &clean])
            .creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        cmd.args(["-c", &count_str, &clean]);
    }

    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = cmd.spawn()?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| NextShellError::Other("无法捕获 ping 标准输出".into()))?;
    let stderr = child.stderr.take();

    let (tx, mut rx) = mpsc::unbounded_channel::<String>();

    let tx_out = tx.clone();
    let out_task = tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut raw_line = Vec::new();
        loop {
            raw_line.clear();
            match reader.read_until(b'\n', &mut raw_line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if tx_out.send(decode_console_line(&raw_line)).is_err() {
                        break;
                    }
                }
            }
        }
    });

    let err_task = stderr.map(|err_pipe| {
        let tx_err = tx.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(err_pipe);
            let mut raw_line = Vec::new();
            loop {
                raw_line.clear();
                match reader.read_until(b'\n', &mut raw_line).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if tx_err.send(decode_console_line(&raw_line)).is_err() {
                            break;
                        }
                    }
                }
            }
        })
    });

    drop(tx);

    while let Some(line) = rx.recv().await {
        on_line(line);
    }

    let _ = out_task.await;
    if let Some(t) = err_task {
        let _ = t.await;
    }
    let _ = child.wait().await;
    Ok(())
}

fn detect_db_format(db_path: &Path) -> &'static str {
    match db_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("mmdb") => "mmdb",
        Some("xdb") => "ip2region",
        _ => "qqwry",
    }
}

fn lookup_single_db(db_path: &Path, ip: IpAddr) -> IpDbLookupEntry {
    let format = detect_db_format(db_path).to_string();
    let path_str = db_path.to_string_lossy().into_owned();

    if !db_path.exists() {
        return IpDbLookupEntry {
            format,
            location: String::new(),
            isp: String::new(),
            asn: None,
            db_path: path_str,
            error: Some("数据库文件不存在".into()),
        };
    }

    let cached = match load_cached_db(db_path, &format) {
        Ok(d) => d,
        Err(e) => {
            return IpDbLookupEntry {
                format,
                location: String::new(),
                isp: String::new(),
                asn: None,
                db_path: path_str,
                error: Some(e.to_string()),
            };
        }
    };

    match (format.as_str(), cached) {
        ("mmdb", CachedDbData::Mmdb(reader)) => match mmdb::lookup_ip_with_reader(&reader, ip) {
            Ok((location, isp, asn)) => IpDbLookupEntry {
                format,
                location,
                isp,
                asn,
                db_path: path_str,
                error: None,
            },
            Err(e) => IpDbLookupEntry {
                format,
                location: String::new(),
                isp: String::new(),
                asn: None,
                db_path: path_str,
                error: Some(e.to_string()),
            },
        },
        ("ip2region", CachedDbData::RawBytes(bytes)) => match ip {
            IpAddr::V4(v4) => match xdb::lookup_ipv4_in_bytes(&bytes, v4) {
                Ok((location, isp)) => IpDbLookupEntry {
                    format,
                    location,
                    isp,
                    asn: None,
                    db_path: path_str,
                    error: None,
                },
                Err(e) => IpDbLookupEntry {
                    format,
                    location: String::new(),
                    isp: String::new(),
                    asn: None,
                    db_path: path_str,
                    error: Some(e.to_string()),
                },
            },
            IpAddr::V6(_) => IpDbLookupEntry {
                format,
                location: String::new(),
                isp: String::new(),
                asn: None,
                db_path: path_str,
                error: Some("ip2region .xdb 仅支持 IPv4（请使用 MMDB 全球库查询 IPv6）".into()),
            },
        },
        (_, CachedDbData::RawBytes(bytes)) => match ip {
            IpAddr::V4(v4) => match qqwry::lookup_ipv4_in_bytes(&bytes, v4) {
                Ok((location, isp)) => IpDbLookupEntry {
                    format,
                    location,
                    isp,
                    asn: None,
                    db_path: path_str,
                    error: None,
                },
                Err(e) => IpDbLookupEntry {
                    format,
                    location: String::new(),
                    isp: String::new(),
                    asn: None,
                    db_path: path_str,
                    error: Some(e.to_string()),
                },
            },
            IpAddr::V6(_) => IpDbLookupEntry {
                format,
                location: String::new(),
                isp: String::new(),
                asn: None,
                db_path: path_str,
                error: Some("QQWry .dat 仅支持 IPv4（请使用 MMDB 全球库查询 IPv6）".into()),
            },
        },
        _ => IpDbLookupEntry {
            format,
            location: String::new(),
            isp: String::new(),
            asn: None,
            db_path: path_str,
            error: Some("离线 IP 库缓存类型不匹配".into()),
        },
    }
}

fn looks_like_china(entry: &IpDbLookupEntry) -> bool {
    let text = format!("{} {}", entry.location, entry.isp);
    let lower = text.to_ascii_lowercase();
    text.contains("中国")
        || text.contains("电信")
        || text.contains("联通")
        || text.contains("移动")
        || text.contains("铁通")
        || text.contains("教育网")
        || lower.contains("china")
        || lower.contains("|cn|")
}

fn is_valid_geo(entry: &IpDbLookupEntry) -> bool {
    entry.error.is_none() && !entry.location.trim().is_empty() && entry.location.trim() != "未知"
}

fn merge_dual_geo(
    ip: IpAddr,
    cn: &Option<IpDbLookupEntry>,
    global: &Option<IpDbLookupEntry>,
) -> (String, String, Option<String>, String) {
    let cn_ok = cn.as_ref().filter(|e| is_valid_geo(e));
    let gl_ok = global.as_ref().filter(|e| is_valid_geo(e));
    let gl_asn = global.as_ref().and_then(|e| e.asn.clone());

    if ip.is_ipv6() {
        if let Some(g) = gl_ok {
            return (
                g.location.clone(),
                g.isp.clone(),
                g.asn.clone(),
                "global".into(),
            );
        }
        if let Some(c) = cn_ok {
            return (
                c.location.clone(),
                c.isp.clone(),
                c.asn.clone(),
                "cn".into(),
            );
        }
        return (
            "暂未查询到 IPv6 归属地（请配置 .mmdb 全球库）".into(),
            String::new(),
            None,
            "none".into(),
        );
    }

    match (cn_ok, gl_ok) {
        (Some(c), Some(g)) => {
            if looks_like_china(c) || looks_like_china(g) {
                let isp = if !c.isp.is_empty() {
                    c.isp.clone()
                } else {
                    g.isp.clone()
                };
                (
                    c.location.clone(),
                    isp,
                    gl_asn.or_else(|| c.asn.clone()),
                    "cn".into(),
                )
            } else {
                let isp = if !g.isp.is_empty() {
                    g.isp.clone()
                } else {
                    c.isp.clone()
                };
                (
                    g.location.clone(),
                    isp,
                    gl_asn.or_else(|| c.asn.clone()),
                    "global".into(),
                )
            }
        }
        (Some(c), None) => (
            c.location.clone(),
            c.isp.clone(),
            c.asn.clone(),
            "cn".into(),
        ),
        (None, Some(g)) => (
            g.location.clone(),
            g.isp.clone(),
            g.asn.clone(),
            "global".into(),
        ),
        (None, None) => (
            "未配置或未命中离线 IP 库".into(),
            String::new(),
            None,
            "none".into(),
        ),
    }
}

pub async fn lookup_dns_and_geo_dual(
    query: &str,
    cn_db: Option<&Path>,
    global_db: Option<&Path>,
) -> Result<IpGeoResult> {
    let trimmed = normalize_target_host(query);
    if trimmed.is_empty() {
        return Err(NextShellError::Other("请输入 IP 或域名".into()));
    }

    let mut resolved_ips: Vec<String> = Vec::new();
    let mut primary_ip: Option<IpAddr> = None;

    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        resolved_ips.push(ip.to_string());
        primary_ip = Some(ip);
    } else {
        let iter = lookup_host(format_host_port(&trimmed, 80))
            .await
            .map_err(|e| NextShellError::Other(format!("DNS 解析失败: {e}")))?;
        for sock in iter {
            let ip = sock.ip();
            let s = ip.to_string();
            if !resolved_ips.contains(&s) {
                resolved_ips.push(s);
            }
            // Prefer IPv4 as primary when both A and AAAA exist, else take IPv6
            match (primary_ip, ip) {
                (None, _) => primary_ip = Some(ip),
                (Some(IpAddr::V6(_)), IpAddr::V4(_)) => primary_ip = Some(ip),
                _ => {}
            }
        }
    }

    let Some(ip) = primary_ip else {
        return Err(NextShellError::Other(format!("无法解析目标: {trimmed}")));
    };

    let cn_path = cn_db.map(Path::to_path_buf);
    let global_path = global_db.map(Path::to_path_buf);

    let (cn_result, global_result) = tokio::task::spawn_blocking(move || {
        let cn = cn_path.as_deref().map(|p| lookup_single_db(p, ip));
        let gl = global_path.as_deref().map(|p| lookup_single_db(p, ip));
        (cn, gl)
    })
    .await
    .map_err(|e| NextShellError::Other(format!("离线 IP 库查询任务异常: {e}")))?;

    let (location, isp, asn, primary_source) = merge_dual_geo(ip, &cn_result, &global_result);

    Ok(IpGeoResult {
        query: trimmed,
        resolved_ips,
        ip: ip.to_string(),
        location,
        isp,
        asn,
        primary_source,
        cn_result,
        global_result,
    })
}

#[cfg(test)]
mod dual_tests {
    use super::*;
    use std::net::Ipv4Addr;

    #[test]
    fn normalizes_urls_ports_and_ipv6_targets() {
        assert_eq!(normalize_target_host("https://Example.COM:8443/a/b?x=1"), "Example.COM");
        assert_eq!(normalize_target_host("http://192.168.1.1:8080/login"), "192.168.1.1");
        assert_eq!(normalize_target_host("root@10.0.0.5:22"), "10.0.0.5");
        assert_eq!(normalize_target_host("[2001:db8::1]:443"), "2001:db8::1");
        assert_eq!(normalize_target_host("2606:4700:4700::1111"), "2606:4700:4700::1111");
        assert_eq!(format_host_port("2001:db8::1", 443), "[2001:db8::1]:443");
        assert_eq!(format_host_port("1.1.1.1", 443), "1.1.1.1:443");
    }

    #[test]
    fn prefers_cn_for_domestic_and_global_for_overseas() {
        let cn = Some(IpDbLookupEntry {
            format: "qqwry".into(),
            location: "中国 浙江省 杭州市".into(),
            isp: "阿里云".into(),
            asn: None,
            db_path: "qqwry.dat".into(),
            error: None,
        });
        let gl = Some(IpDbLookupEntry {
            format: "mmdb".into(),
            location: "China Hangzhou".into(),
            isp: "Alibaba".into(),
            asn: Some("AS37963".into()),
            db_path: "GeoLite2-City.mmdb".into(),
            error: None,
        });

        let (loc, isp, asn, src) = merge_dual_geo(IpAddr::V4(Ipv4Addr::new(223, 5, 5, 5)), &cn, &gl);
        assert_eq!(src, "cn");
        assert_eq!(loc, "中国 浙江省 杭州市");
        assert_eq!(isp, "阿里云");
        assert_eq!(asn.as_deref(), Some("AS37963"));

        let cn_overseas = Some(IpDbLookupEntry {
            format: "qqwry".into(),
            location: "美国".into(),
            isp: "".into(),
            asn: None,
            db_path: "qqwry.dat".into(),
            error: None,
        });
        let gl_overseas = Some(IpDbLookupEntry {
            format: "mmdb".into(),
            location: "United Kingdom London".into(),
            isp: "Google Cloud".into(),
            asn: Some("AS396982".into()),
            db_path: "GeoLite2-City.mmdb".into(),
            error: None,
        });

        let (loc2, isp2, asn2, src2) = merge_dual_geo(
            IpAddr::V4(Ipv4Addr::new(35, 189, 190, 67)),
            &cn_overseas,
            &gl_overseas,
        );
        assert_eq!(src2, "global");
        assert_eq!(loc2, "United Kingdom London");
        assert_eq!(isp2, "Google Cloud");
        assert_eq!(asn2.as_deref(), Some("AS396982"));
    }

    #[tokio::test]
    async fn real_bundled_ipdb_smoke_test_if_present() {
        let cn = Path::new("../../resources/ipdb/ip2region.xdb");
        let gl = Path::new("../../resources/ipdb/dbip-city-lite.mmdb");
        if !cn.exists() || !gl.exists() {
            return;
        }
        let r_cn = lookup_dns_and_geo_dual("223.5.5.5", Some(cn), Some(gl))
            .await
            .unwrap();
        println!(
            "CN 223.5.5.5 => {:?} | {:?} | {:?}",
            r_cn.primary_source, r_cn.location, r_cn.isp
        );
        assert_eq!(r_cn.primary_source, "cn");
        assert!(!r_cn.location.is_empty());

        let r_ov = lookup_dns_and_geo_dual("8.8.8.8", Some(cn), Some(gl))
            .await
            .unwrap();
        println!(
            "OV 8.8.8.8 => {:?} | {:?} | {:?}",
            r_ov.primary_source, r_ov.location, r_ov.isp
        );
        assert_eq!(r_ov.primary_source, "global");
        assert!(!r_ov.location.is_empty());

        let r_v6 = lookup_dns_and_geo_dual("2606:4700:4700::1111", Some(cn), Some(gl))
            .await
            .unwrap();
        println!(
            "V6 2606:4700:4700::1111 => {:?} | {:?} | {:?}",
            r_v6.primary_source, r_v6.location, r_v6.isp
        );
        assert_eq!(r_v6.primary_source, "global");
        assert!(!r_v6.location.is_empty());
    }
}
