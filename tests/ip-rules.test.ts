import { describe, expect, it } from "vitest";
import { checkAddress, checkUrl } from "@/lib/net/ip-rules";

const blocked = (ip: string) => expect(checkAddress(ip).allowed, ip).toBe(false);
const allowed = (ip: string) => expect(checkAddress(ip).allowed, ip).toBe(true);

describe("address rules", () => {
  it("refuses cloud instance metadata", () => {
    // §13 names this one. A single successful request here can hand over the
    // credentials this service runs as.
    blocked("169.254.169.254");
    blocked("169.254.0.1");
    // GCP and Azure sit on the same link-local range.
    blocked("169.254.169.253");
  });

  it("refuses loopback", () => {
    blocked("127.0.0.1");
    blocked("127.1.2.3");
    blocked("0.0.0.0");
  });

  it("refuses private and carrier ranges", () => {
    blocked("10.0.0.1");
    blocked("10.255.255.255");
    blocked("172.16.0.1");
    blocked("172.31.255.255");
    blocked("192.168.1.1");
    blocked("100.64.0.1");
  });

  it("allows the public internet either side of a private range", () => {
    allowed("8.8.8.8");
    allowed("1.1.1.1");
    // 172.15 and 172.32 sit just outside 172.16/12 — an off-by-one in the mask
    // would either let private hosts through or block ordinary ones.
    allowed("172.15.255.255");
    allowed("172.32.0.0");
    allowed("11.0.0.1");
    allowed("169.253.255.255");
    allowed("169.255.0.0");
  });

  it("sees through IPv4-mapped IPv6", () => {
    // ::ffff:169.254.169.254 reaches exactly the same metadata service. Judging
    // it as "some IPv6 host" would undo every rule above.
    blocked("::ffff:169.254.169.254");
    blocked("::ffff:127.0.0.1");
    blocked("::ffff:10.0.0.1");
    allowed("::ffff:8.8.8.8");
  });

  it("refuses IPv6 loopback and local scopes", () => {
    blocked("::1");
    blocked("::");
    blocked("fc00::1");
    blocked("fd12:3456::1");
    blocked("fe80::1");
    blocked("fe80::1%eth0");
    blocked("ff02::1");
    allowed("2606:4700:4700::1111");
  });

  it("refuses addresses written to confuse a parser", () => {
    // Some parsers read a leading zero as octal and 0x7f as hex, and disagree
    // with each other about the result. Anything not plain dotted-quad is out.
    blocked("0177.0.0.1");
    blocked("0x7f.0.0.1");
    blocked("127.0.0.01");
    blocked("2130706433");
    blocked("999.1.1.1");
    blocked("1.2.3");
  });
});

describe("url rules", () => {
  it("accepts only http and https", () => {
    expect("url" in checkUrl("https://example.com")).toBe(true);
    expect("url" in checkUrl("http://example.com")).toBe(true);
    for (const bad of [
      "file:///etc/passwd",
      "gopher://example.com",
      "data:text/html,<script>alert(1)</script>",
      "ftp://example.com",
      "javascript:alert(1)",
      "not a url",
    ]) {
      expect("error" in checkUrl(bad), bad).toBe(true);
    }
  });
});
