import { describe, expect, test } from "bun:test";
import { CLOUD_METADATA_ADDRESSES, internalAddressRefusal, internalHostRefusal, internalNameRefusal, ipv6Groups, isCloudMetadataAddress } from "./internalHost";

describe("internalAddressRefusal", () => {
  test("loopback, private, link-local, CGNAT, metadata, multicast and reserved addresses are refused, v4 and v6", () => {
    for (const ip of [
      "127.0.0.1", "0.0.0.0", "10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
      "100.64.0.1", "100.100.100.200", "192.0.0.192", "198.18.0.1", "224.0.0.1", "255.255.255.255",
      "::", "::1", "fd00:ec2::254", "fc00::1", "fe80::1", "fec0::1", "ff02::1",
      "::ffff:10.0.0.1", "::ffff:a9fe:a9fe", "::ffff:127.0.0.1", "64:ff9b::a9fe:a9fe", "2002:0a00:0001::1",
      "2001:db8::1", "2001::1", "::10.0.0.1", "nonsense",
    ]) expect([ip, internalAddressRefusal(ip) !== null]).toEqual([ip, true]);
  });

  test("public addresses pass", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "2a00:1450:4001::200e", "::ffff:8.8.8.8", "2002:0808:0808::1"]) {
      expect([ip, internalAddressRefusal(ip)]).toEqual([ip, null]);
    }
  });

  test("IPv6 parses every textual form", () => {
    expect(ipv6Groups("[::1]")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(ipv6Groups("fe80::1%en0")).toEqual([0xfe80, 0, 0, 0, 0, 0, 0, 1]);
    expect(ipv6Groups("::ffff:1.2.3.4")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x0102, 0x0304]);
    expect(ipv6Groups("1:2:3:4:5:6:7:8")).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(ipv6Groups("1::2::3")).toBeNull();
    expect(ipv6Groups("1:2:3")).toBeNull();
  });
});

describe("internalHostRefusal", () => {
  test("internal names, docker service names and literal private hosts are refused", () => {
    for (const url of [
      "http://localhost:3210", "http://postgres:5432", "http://convex-backend:3210/api", "http://metadata.google.internal",
      "http://printer.local", "http://nas.home.arpa", "http://169.254.169.254/latest/meta-data", "http://[fd00:ec2::254]",
      "http://2130706433", "http://0x7f.1", "file:///etc/passwd", "http://api.codecast.test",
    ]) expect([url, internalHostRefusal(url, ["codecast.test"]) !== null]).toEqual([url, true]);
  });

  test("public hosts pass over http and https", () => {
    for (const url of ["http://api.example.com/v1", "https://api.example.com", "http://8.8.8.8:8080/x", "https://[2606:4700::1111]/"]) {
      expect([url, internalHostRefusal(url)]).toEqual([url, null]);
    }
  });
});

describe("isCloudMetadataAddress", () => {
  test("each metadata address is one, in every form that reaches it, and each is refused as private", () => {
    for (const ip of CLOUD_METADATA_ADDRESSES) {
      expect(isCloudMetadataAddress(ip), ip).toBe(true);
      expect(internalAddressRefusal(ip), ip).not.toBeNull();
    }
    for (const ip of ["[fd00:ec2::254]", "FD00:EC2:0:0:0:0:0:254", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1", "::ffff:100.100.100.200", "64:ff9b::c000:c0", "::a9fe:a9fe"]) {
      expect(isCloudMetadataAddress(ip), ip).toBe(true);
    }
  });

  test("so are the other link-local credential endpoints: the whole IPv4 link-local block, fe80::/10, AWS's and GCP's IPv6 blocks", () => {
    for (const ip of [
      "169.254.170.2", "169.254.170.23", "169.254.0.23", "169.254.1.1", "169.254.0.0", "169.254.255.255",
      "fd00:ec2::23", "fd00:ec2:ffff::1", "fd20:ce::254", "fd20:ce:0:1::1", "fe80::1", "febf::1", "fe80::a:b:c:d",
      "::ffff:169.254.170.2", "::ffff:a9fe:aa02", "64:ff9b::a9fe:aa17", "2002:a9fe:aa02::1", "::a9fe:aa02",
    ]) {
      expect(isCloudMetadataAddress(ip), ip).toBe(true);
    }
  });

  test("so is the IPv4 carried in the local-use NAT64 prefix and in SIIT, which the guard does not judge by that IPv4", () => {
    for (const ip of ["64:ff9b:1::a9fe:a9fe", "64:ff9b:1:2:3:4:a9fe:a9fe", "::ffff:0:a9fe:a9fe", "::ffff:0:a9fe:aa02", "64:ff9b:1::6464:64c8", "::ffff:0:c000:c0", "64:ff9b:1::a9fe:aa17"]) {
      expect(isCloudMetadataAddress(ip), ip).toBe(true);
    }
    for (const ip of ["64:ff9b:1::a00:5", "::ffff:0:a00:5", "64:ff9b:1::808:808", "::ffff:0:808:808"]) {
      expect(isCloudMetadataAddress(ip), ip).toBe(false);
      // Still refused as a host, as before: only the metadata and loopback checks learned the carried IPv4.
      expect(internalAddressRefusal(ip), ip).not.toBeNull();
    }
  });

  test("a neighbour, a public address and a non-address are not", () => {
    for (const ip of ["169.253.255.255", "169.255.0.0", "100.100.100.201", "192.0.0.193", "fd00:ec3::254", "fd00::254", "fd20:cf::1", "fd21:ce::1", "fec0::1", "ff02::1", "10.0.0.1", "::1", "8.8.8.8", "::ffff:10.0.0.1", "2002:a00:1::1", "kaneo.lan", ""]) {
      expect(isCloudMetadataAddress(ip), ip).toBe(false);
    }
  });
});

describe("internalNameRefusal", () => {
  test("a local suffix or a single label looks internal, a dotted public name does not", () => {
    for (const host of ["tracker.internal", "kaneo.lan", "localhost", "a.b.local", "postgres"]) expect(internalNameRefusal(host), host).not.toBeNull();
    for (const host of ["tracker.example.com", "api.linear.app"]) expect(internalNameRefusal(host), host).toBeNull();
  });
});

describe("empty labels in a host", () => {
  test("a host with an empty label (two trailing dots, or two dots anywhere) is refused, so it cannot slip past a name check", () => {
    for (const url of ["https://convex.codecast.sh../x", "https://tracker.internal../x", "https://a..example.com/", "https://example.com../"]) {
      expect(internalHostRefusal(url, ["convex.codecast.sh"]), url).not.toBeNull();
    }
    // One trailing dot is the same name, and a plain name is still fine.
    expect(internalHostRefusal("https://tracker.example.com./", [])).toBeNull();
    expect(internalHostRefusal("https://convex.codecast.sh./", ["convex.codecast.sh"])).not.toBeNull();
  });
});
