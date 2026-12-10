import assert from "node:assert/strict";
import type * as os from "node:os";
import { describe, it } from "node:test";
import {
  describeDialAddresses,
  dialRank,
  hasLocalAddress,
  isDialableAddress,
} from "../src/companionCore";

/**
 * A wildcard bind advertises the addresses a phone could dial.
 *
 * `os.networkInterfaces()` reports addresses nobody can reach — a disconnected
 * adapter's APIPA fallback (`169.254.x.x`, which is what a Tailscale adapter
 * shows when the tailnet is down) and virtual/host-only adapters. Live case
 * 2026-09-15: the tray's primary row (and "copy this URL") said
 * `http://169.254.1.1:12421 (Tailscale)` — dead on arrival.
 */

/** Build a fake interface table entry. */
function iface(address: string, internal = false): os.NetworkInterfaceInfo {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/24`,
  } as os.NetworkInterfaceInfo;
}

describe("dialable addresses", () => {
  it("drops addresses no other device can reach", () => {
    assert.equal(isDialableAddress("169.254.1.1"), false); // APIPA / link-local
    assert.equal(isDialableAddress("127.0.0.1"), false);
    assert.equal(isDialableAddress("0.0.0.0"), false);
    assert.equal(isDialableAddress("224.0.0.1"), false);
    assert.equal(isDialableAddress("255.255.255.255"), false);
    assert.equal(isDialableAddress("not-an-ip"), false);
  });

  it("keeps tailnet, LAN and global addresses", () => {
    assert.equal(isDialableAddress("100.64.0.10"), true); // Tailscale CGNAT
    assert.equal(isDialableAddress("192.168.1.10"), true);
    assert.equal(isDialableAddress("10.0.0.5"), true);
    assert.equal(isDialableAddress("172.20.1.4"), true);
    assert.equal(isDialableAddress("8.8.8.8"), true);
  });

  it("ranks tailnet above LAN above the rest", () => {
    assert.ok(dialRank("100.64.0.10") < dialRank("192.168.1.10"));
    assert.ok(dialRank("192.168.1.10") < dialRank("8.8.8.8"));
    // 172.16/12 is private; 172.32+ is not.
    assert.ok(dialRank("172.20.0.1") < dialRank("172.40.0.1"));
  });

  it("pushes virtual/host-only adapters below real ones", () => {
    assert.ok(
      dialRank("192.168.56.1", "VirtualBox Host-Only Network") > dialRank("192.168.1.10", "WiFi"),
    );
    assert.ok(dialRank("172.20.0.1", "vEthernet (WSL)") > dialRank("172.20.0.1", "Ethernet"));
    // A tailnet address still wins even if its interface name looks virtual.
    assert.ok(dialRank("100.64.0.10", "Tailscale") < dialRank("192.168.1.10", "WiFi"));
  });

  it("puts a mesh/VPN address first — that is the one a phone can always use", () => {
    // ZeroTier hands out RFC1918 addresses, so ranking by address alone would
    // tie it with the LAN; the interface name is what identifies it.
    assert.ok(dialRank("172.22.0.9", "ZeroTier One [abc]") < dialRank("192.168.1.10", "WiFi"));
    assert.ok(dialRank("10.5.0.2", "NordLynx") < dialRank("192.168.1.10", "WiFi"));
    assert.ok(dialRank("10.5.0.2", "Netbird") < dialRank("192.168.1.10", "WiFi"));
    assert.ok(dialRank("192.168.1.10", "WireGuard Tunnel") < dialRank("192.168.1.10", "WiFi"));
  });
});

describe("network addressing", () => {
  it("knows which addresses exist locally", () => {
    const table = { Tailscale: [iface("100.64.0.10")] };
    assert.equal(hasLocalAddress("100.64.0.10", table), true);
    assert.equal(hasLocalAddress("169.254.1.1", table), false);
    // A wildcard/unspecified bind never waits for an address.
    assert.equal(hasLocalAddress("0.0.0.0", table), true);
    assert.equal(hasLocalAddress("", table), true);
  });
});

describe("describeDialAddresses", () => {
  it("filters the junk and keeps both real candidates", () => {
    const { urls, reachable } = describeDialAddresses("0.0.0.0", 12421, {
      Tailscale: [iface("169.254.1.1")],
      "Ethernet 3": [iface("192.168.56.1")],
      WiFi: [iface("192.168.1.10")],
      Loopback: [iface("127.0.0.1", true)],
    });
    assert.equal(reachable, true);
    // The APIPA "Tailscale" address is gone; the real ones survive.
    assert.deepEqual(urls.map((u) => u.address).sort(), ["192.168.1.10", "192.168.56.1"]);
    assert.equal(
      urls.some((u) => u.address.startsWith("169.254.")),
      false,
    );
  });

  it("puts a real adapter above a virtual one", () => {
    const { urls } = describeDialAddresses("0.0.0.0", 12421, {
      "VirtualBox Host-Only Network": [iface("192.168.56.1")],
      WiFi: [iface("192.168.1.10")],
    });
    assert.equal(urls[0]?.url, "http://192.168.1.10:12421");
  });

  it("prefers a connected tailnet address over the LAN one", () => {
    const { urls } = describeDialAddresses("0.0.0.0", 12421, {
      WiFi: [iface("192.168.1.10")],
      Tailscale: [iface("100.64.0.10")],
    });
    assert.equal(urls[0]?.url, "http://100.64.0.10:12421");
    assert.equal(urls[0]?.label, "Tailscale");
  });

  it("reports nothing reachable when only undialable addresses exist", () => {
    const { urls, reachable } = describeDialAddresses("0.0.0.0", 12421, {
      Tailscale: [iface("169.254.1.1")],
      Bluetooth: [iface("169.254.1.2")],
    });
    assert.deepEqual(urls, []);
    assert.equal(reachable, false);
  });

  it("passes a concrete bind through untouched", () => {
    const { urls, reachable } = describeDialAddresses("100.64.0.10", 12421, {});
    assert.deepEqual(urls, [
      { url: "http://100.64.0.10:12421", address: "100.64.0.10", label: "100.64.0.10" },
    ]);
    assert.equal(reachable, true);
  });

  it("marks a loopback bind as unreachable", () => {
    const { urls, reachable } = describeDialAddresses("127.0.0.1", 12421, {});
    assert.equal(urls[0]?.label, "loopback");
    assert.equal(reachable, false);
  });
});
