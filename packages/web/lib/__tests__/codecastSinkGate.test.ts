import { describe, expect, test } from "bun:test";
import { CODECAST_BACKEND_HOST, codecastSinkGate } from "../codecastSinkGate";

const CODECAST = `https://${CODECAST_BACKEND_HOST}`;
const OWN = "https://convex.selfhost.example";
const KEY = "cc_ing_testtesttesttesttesttesttesttest";

describe("codecastSinkGate", () => {
  test("a codecast.sh backend with only the committed file starts the sink", () => {
    expect(codecastSinkGate({ convexUrl: CODECAST })).toEqual({ start: true });
    expect(codecastSinkGate({ explicitKey: "", convexUrl: `${CODECAST}/` })).toEqual({ start: true });
    expect(codecastSinkGate({ explicitKey: undefined, convexUrl: "HTTPS://Convex.CodeCast.sh" })).toEqual({ start: true });
  });

  test("another backend with only the committed file starts nothing", () => {
    for (const url of [OWN, "http://127.0.0.1:3210", "https://happy-otter-123.convex.cloud", "https://codecast.sh", "https://convex.codecast.sh.evil.example", "https://evil.example/convex.codecast.sh", "https://convex.codecast.sh@evil.example"]) {
      expect(codecastSinkGate({ convexUrl: url })).toEqual({ start: false });
    }
  });

  test("an explicit key starts on any backend, posting to that backend's own door", () => {
    expect(codecastSinkGate({ explicitKey: KEY, convexUrl: OWN })).toEqual({ start: true, ingestKey: KEY, endpoint: `${OWN}/cli/ingest` });
    expect(codecastSinkGate({ explicitKey: ` ${KEY} `, convexUrl: "http://127.0.0.1:3210/x" })).toEqual({ start: true, ingestKey: KEY, endpoint: "http://127.0.0.1:3210/cli/ingest" });
    expect(codecastSinkGate({ explicitKey: KEY, convexUrl: CODECAST })).toEqual({ start: true, ingestKey: KEY });
  });

  test("an explicit key on a raw *.convex.cloud backend posts to its *.convex.site origin, where HTTP actions are served", () => {
    expect(codecastSinkGate({ explicitKey: KEY, convexUrl: "https://happy-otter-123.convex.cloud" })).toEqual({ start: true, ingestKey: KEY, endpoint: "https://happy-otter-123.convex.site/cli/ingest" });
    expect(codecastSinkGate({ explicitKey: KEY, convexUrl: "https://happy-otter-123.convex.cloud/" })).toEqual({ start: true, ingestKey: KEY, endpoint: "https://happy-otter-123.convex.site/cli/ingest" });
    // A look-alike host is not a Convex deployment and keeps its own origin.
    expect(codecastSinkGate({ explicitKey: KEY, convexUrl: "https://acme.cloudfront.net" })).toEqual({ start: true, ingestKey: KEY, endpoint: "https://acme.cloudfront.net/cli/ingest" });
  });

  test("off stops it on codecast.sh and everywhere else", () => {
    for (const off of ["off", "OFF", " Off "]) {
      expect(codecastSinkGate({ explicitKey: off, convexUrl: CODECAST })).toEqual({ start: false });
      expect(codecastSinkGate({ explicitKey: off, convexUrl: OWN })).toEqual({ start: false });
    }
  });

  test("an unset backend is codecast.sh's own build, like its production builds that set nothing", () => {
    expect(codecastSinkGate({})).toEqual({ start: true });
    expect(codecastSinkGate({ convexUrl: undefined })).toEqual({ start: true });
    expect(codecastSinkGate({ explicitKey: KEY, convexUrl: undefined })).toEqual({ start: true, ingestKey: KEY });
    expect(codecastSinkGate({ explicitKey: "off" })).toEqual({ start: false });
  });

  test("a set but unparseable backend starts nothing, even with an explicit key", () => {
    for (const url of [null, "", "   ", "convex.codecast.sh", "convex.selfhost.example", "not a url", "ws://convex.codecast.sh", "ftp://convex.codecast.sh", 42, {}]) {
      expect(codecastSinkGate({ convexUrl: url })).toEqual({ start: false });
      expect(codecastSinkGate({ explicitKey: KEY, convexUrl: url })).toEqual({ start: false });
    }
  });
});
