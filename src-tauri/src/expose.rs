// Opening a port on the router so a share link works from another network.
//
// This is UPnP / IGD, the protocol consumer routers already speak. Nothing is
// installed and nothing is paid for: the app asks the router to forward one
// port and to tell it the public address. When the router will not, or when
// the ISP puts the connection behind carrier-grade NAT, the caller falls back
// to the LAN address and says so.
use std::net::SocketAddr;

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ExposeInfo {
  /// e.g. http://203.0.113.7:40651
  pub address: String,
  pub external_ip: String,
}

// Says *why* an address cannot be reached, because "CGNAT" is wrong for a
// router whose own address is private: that means another router is in front
// of it, which is the usual case in hostels, PGs and shared buildings.
fn unreachable_reason(ip: std::net::IpAddr) -> String {
  match ip {
    std::net::IpAddr::V4(v4) => {
      let octets = v4.octets();
      if octets[0] == 100 && (64..=127).contains(&octets[1]) {
        format!("{ip} is carrier-grade NAT (100.64.0.0/10), so the provider does not let anything in from outside")
      } else if v4.is_private() {
        format!("{ip} is a private address, so your router is itself behind another router. That is double NAT: a port opened on your router still leads nowhere, because the router in front of it is not forwarding.")
      } else if v4.is_loopback() || v4.is_link_local() || octets[0] == 0 {
        format!("{ip} is not a public address")
      } else {
        format!("{ip} cannot be reached from outside")
      }
    }
    std::net::IpAddr::V6(v6) => {
      if v6.is_unique_local() || v6.is_unicast_link_local() {
        format!("{ip} is a private IPv6 address")
      } else {
        format!("{ip} cannot be reached from outside")
      }
    }
  }
}

fn public_ip(ip: std::net::IpAddr) -> bool {
  if ip.is_loopback() || ip.is_unspecified() {
    return false;
  }
  match ip {
    std::net::IpAddr::V4(v4) => {
      let octets = v4.octets();
      // Private, link-local, CGNAT and 0/8 are all unreachable from outside.
      !(v4.is_private()
        || v4.is_link_local()
        || octets[0] == 0
        || (octets[0] == 100 && (64..=127).contains(&octets[1])))
    }
    std::net::IpAddr::V6(v6) => !(v6.is_unique_local() || v6.is_unicast_link_local()),
  }
}

pub async fn map_port(port: u16, local_ip: std::net::IpAddr, lifetime_secs: u32) -> Result<ExposeInfo, String> {
  use igd_next::aio::tokio::search_gateway;

  let gateway = search_gateway(Default::default())
    .await
    .map_err(|error| format!("no router answered UPnP: {error}"))?;
  let external_ip = gateway
    .get_external_ip()
    .await
    .map_err(|error| format!("could not read the router's public address: {error}"))?;

  if !public_ip(external_ip) {
    return Err(format!(
      "{}. A link cannot work from another network on this connection.",
      unreachable_reason(external_ip)
    ));
  }

  gateway
    .add_port(
      igd_next::PortMappingProtocol::TCP,
      port,
      SocketAddr::new(local_ip, port),
      lifetime_secs,
      "Vault share",
    )
    .await
    .map_err(|error| format!("the router refused the port mapping: {error}"))?;

  Ok(ExposeInfo {
    address: format!("http://{external_ip}:{port}"),
    external_ip: external_ip.to_string(),
  })
}

pub async fn unmap_port(port: u16) -> Result<(), String> {
  use igd_next::aio::tokio::search_gateway;
  let gateway = search_gateway(Default::default())
    .await
    .map_err(|error| error.to_string())?;
  gateway
    .remove_port(igd_next::PortMappingProtocol::TCP, port)
    .await
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn share_expose(port: u16, local_ip: String) -> Result<ExposeInfo, String> {
  let ip: std::net::IpAddr = local_ip
    .trim()
    .parse()
    .map_err(|_| "that is not an address".to_string())?;
  // A one-hour mapping, refreshed whenever sharing starts again.
  map_port(port, ip, 3600).await
}

#[tauri::command]
pub async fn share_expose_stop(port: u16) -> Result<(), String> {
  unmap_port(port).await
}

#[cfg(test)]
mod tests {
  use super::public_ip;

  #[test]
  fn only_public_addresses_count() {
    use std::net::IpAddr;
    for private in [
      "192.168.1.5",
      "10.0.0.1",
      "172.16.0.1",
      "127.0.0.1",
      "169.254.1.1",
      "100.64.0.1",
      "100.127.255.254",
      "0.0.0.0",
    ] {
      assert!(!public_ip(private.parse::<IpAddr>().unwrap()), "{private}");
    }
    for public in ["203.0.113.7", "8.8.8.8", "100.128.0.1", "100.63.255.255"] {
      assert!(public_ip(public.parse::<IpAddr>().unwrap()), "{public}");
    }
  }
}
