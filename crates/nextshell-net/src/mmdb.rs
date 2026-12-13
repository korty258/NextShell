use nextshell_core::{NextShellError, Result};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::net::IpAddr;
use std::path::Path;

#[derive(Debug, Deserialize, Default)]
struct GeoNames {
    names: Option<BTreeMap<String, String>>,
    iso_code: Option<String>,
    code: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum StrOrGeo {
    Str(String),
    Geo(GeoNames),
}

impl StrOrGeo {
    fn pick(&self) -> Option<String> {
        match self {
            StrOrGeo::Str(s) => {
                let t = s.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t.to_string())
                }
            }
            StrOrGeo::Geo(g) => pick_name(g),
        }
    }
}

/// Flexible schema compatible with MaxMind GeoLite2-City, GeoLite2-Country, GeoLite2-ASN,
/// DB-IP Lite City/Country, and IPinfo Lite MMDB files.
#[derive(Debug, Deserialize, Default)]
struct GenericMmdbRecord {
    // MaxMind / DB-IP standard fields
    country: Option<GeoNames>,
    registered_country: Option<GeoNames>,
    subdivisions: Option<Vec<GeoNames>>,
    city: Option<GeoNames>,
    continent: Option<StrOrGeo>,
    autonomous_system_number: Option<u32>,
    autonomous_system_organization: Option<String>,
    // IPinfo Lite flat fields
    country_name: Option<String>,
    asn: Option<String>,
    as_name: Option<String>,
    as_domain: Option<String>,
}

fn pick_name(g: &GeoNames) -> Option<String> {
    if let Some(map) = &g.names {
        for lang in ["zh-CN", "zh", "en"] {
            if let Some(v) = map.get(lang) {
                if !v.trim().is_empty() {
                    return Some(v.trim().to_string());
                }
            }
        }
        if let Some((_, first)) = map.iter().next() {
            if !first.trim().is_empty() {
                return Some(first.trim().to_string());
            }
        }
    }
    g.iso_code.clone().or_else(|| g.code.clone())
}

pub fn open_reader(db_path: &Path) -> Result<maxminddb::Reader<Vec<u8>>> {
    maxminddb::Reader::open_readfile(db_path)
        .map_err(|e| NextShellError::Other(format!("无法打开 MMDB 数据库: {e}")))
}

/// Returns (location, isp_or_org, asn_label) using an already-loaded MMDB reader.
pub fn lookup_ip_with_reader(
    reader: &maxminddb::Reader<Vec<u8>>,
    ip: IpAddr,
) -> Result<(String, String, Option<String>)> {
    let rec: GenericMmdbRecord = match reader.lookup(ip) {
        Ok(r) => r,
        Err(maxminddb::MaxMindDBError::AddressNotFoundError(_)) => {
            return Ok(("未知".into(), String::new(), None));
        }
        Err(e) => return Err(NextShellError::Other(format!("MMDB 查询失败: {e}"))),
    };

    let mut loc_parts: Vec<String> = Vec::new();
    let country_name = rec
        .country
        .as_ref()
        .and_then(pick_name)
        .or_else(|| rec.registered_country.as_ref().and_then(pick_name))
        .or_else(|| rec.country_name.clone())
        .or_else(|| rec.continent.as_ref().and_then(StrOrGeo::pick));
    if let Some(c) = country_name {
        loc_parts.push(c);
    }
    if let Some(subs) = &rec.subdivisions {
        if let Some(first) = subs.first().and_then(pick_name) {
            if !loc_parts.contains(&first) {
                loc_parts.push(first);
            }
        }
    }
    if let Some(city) = rec.city.as_ref().and_then(pick_name) {
        if !loc_parts.contains(&city) {
            loc_parts.push(city);
        }
    }

    let asn = rec
        .autonomous_system_number
        .map(|n| format!("AS{n}"))
        .or(rec.asn);

    let org = rec
        .autonomous_system_organization
        .or(rec.as_name)
        .or(rec.as_domain)
        .unwrap_or_default();

    let loc = if loc_parts.is_empty() {
        if !org.is_empty() {
            org.clone()
        } else {
            "未知".into()
        }
    } else {
        loc_parts.join(" ")
    };

    Ok((loc, org, asn))
}

/// Returns (location, isp_or_org, asn_label)
pub fn lookup_ip(db_path: &Path, ip: IpAddr) -> Result<(String, String, Option<String>)> {
    let reader = open_reader(db_path)?;
    lookup_ip_with_reader(&reader, ip)
}
