#!/usr/bin/env node
// CHORUS Operator CLI: init, register, status, analyze, verify-token
import { resolve } from "node:path";
import { FileStore } from "../src/store/file-store.mjs";
import { ChorusLeaseBroker } from "../src/broker/lease-broker.mjs";

const args = process.argv.slice(2);
let statePath = process.env.CHORUS_STATE_PATH || resolve(process.cwd(), ".chorus", "state.json");
const positional = [];

for (let i = 0; i < args.length; i++) {
  if ((args[i] === "--state" || args[i] === "-s") && args[i + 1]) {
    statePath = resolve(args[++i]);
  } else {
    positional.push(args[i]);
  }
}

const cmd = positional[0] || "help";
const store = new FileStore(statePath);
const broker = new ChorusLeaseBroker({ store });

switch (cmd) {
  case "init": {
    // Initialize empty state & workspace HMAC secret
    store.getSecretHex();
    const snap = broker.getStateSnapshot();
    console.log(JSON.stringify({ initialized: true, statePath, stateVersion: snap.stateVersion }, null, 2));
    break;
  }
  case "register": {
    // Usage: chorus-cli register A=1 B=2 file:src/auth.ts=1
    const specs = positional.slice(1).map((tok) => {
      const idx = tok.lastIndexOf("=");
      if (idx === -1) return { id: tok, capacity: 1 };
      return { id: tok.slice(0, idx), capacity: Number(tok.slice(idx + 1)) };
    });
    if (specs.length === 0) {
      console.error("Usage: chorus-cli register <id>[=<cap>] ...");
      process.exit(1);
    }
    console.log(JSON.stringify(broker.registerResources(specs), null, 2));
    break;
  }
  case "status":
  case "analyze": {
    console.log(JSON.stringify(broker.analyzeSafety(), null, 2));
    break;
  }
  case "verify-token": {
    const token = positional[1];
    if (!token) {
      console.error("Usage: chorus-cli verify-token <leaseToken>");
      process.exit(1);
    }
    console.log(JSON.stringify(broker.verifyToken(token), null, 2));
    break;
  }
  default: {
    console.log(
      "CHORUS CLI — Option-Set Capability Lease Operator Tool\n\n" +
      "Commands:\n" +
      "  chorus-cli init [--state <path>]               Initialize .chorus state & HMAC key\n" +
      "  chorus-cli register <id>[=<cap>] ...           Register managed resources\n" +
      "  chorus-cli status                              Show active leases, exact slack & safety\n" +
      "  chorus-cli verify-token <token>                Verify HMAC-signed capability lease token\n"
    );
  }
}
