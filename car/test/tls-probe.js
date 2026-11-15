'use strict';
/*
 * TLS probe for the head unit's runtime (Node 8.16.2): plain ES2017 CommonJS, Node's core modules only.
 *
 * It asks the backend's GET /api/health the way the car's uplink asks the backend
 * (car/src/uplink/https-client.ts): Node's https.request through a keep-alive agent with one socket,
 * `Accept: application/json`, Node's own bundled root certificates (no `ca` option), certificate verification
 * on (rejectUnauthorized is never set), and a 15 s timeout. It prints the runtime, the certificate chain the
 * connection was verified with, and the result. More hosts can be asked the same way on their root path:
 * a --tls-only host must pass too (any HTTP reply counts), a --canary host is printed and never counts.
 *
 *   node car/test/tls-probe.js <backend-host[:port]> [--tls-only <host[:port]>]... [--canary <host[:port]>]...
 *
 * Exit status: 0 when the backend (a verified connection and HTTP 2xx) and every --tls-only host (a verified
 * connection) passed; 1 when one did not; 2 for a bad argument. Host arguments are host names or IPv4
 * addresses with an optional :port: letters, digits, dots and hyphens only.
 *
 * Where it differs from the car: names resolve through the system resolver (the car asks the uplink lease's DNS
 * servers, which does not change the certificate check), and no device bearer is sent (/api/health is open).
 *
 * When a verified connection fails on its certificate, a second handshake reads the chain the server presents,
 * only to print it next to the failure: it does not verify, sends no request, and its outcome never counts.
 *
 * What the log shows about the backend: the workflow runs in a public repository and masks only the host string it
 * is given, so nothing that names the backend another way is printed. The backend's leaf certificate shows its
 * issuer and its validity in days, never its subject, altnames or fingerprint (certificate-transparency logs and
 * internet-scan indexes map those back to the host names) and never its exact validity times (with the issuer they
 * narrow such a search to a few certificates). A backend failure shows its code, never its message: Node 8 puts the
 * certificate's altnames in a host-name mismatch message and the address in a connect error. The certificates above
 * the leaf are shared CA certificates and print in full, as does everything about the --tls-only and --canary hosts.
 *
 * Why CERT_HAS_EXPIRED is worth a look here: Node 8.16.2's OpenSSL 1.0.2s builds the path from the certificates
 * the server sends before it looks in the root store (deps/openssl/openssl/crypto/x509/x509_vfy.c at v8.16.2,
 * lines 245-297 and 394-425), so an expired cross-sign the server still sends fails the check even with a right
 * clock. On the car that is the uplink kind `clock`; here the clock is right, so it is the chain.
 *
 * .github/workflows/tls-check.yml runs it on the real Node 8.16.2 (manually, with the backend's host name).
 */
const https = require('https');
const net = require('net');
const tls = require('tls');

/** The car's request timeout (car/src/uplink/https-client.ts HTTPS_TIMEOUT_MS). */
const TIMEOUT_MS = 15000;
const HEALTH_PATH = '/api/health';
/** A host name or IPv4 address (at most 253 characters) with an optional :port. */
const HOST_PATTERN = /^([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)(?::([0-9]{1,5}))?$/;
/** Codes of a certificate or TLS failure, as the car's classifier reads them (https-client.ts TLS_CODE). */
const TLS_CODE = /^(ERR_TLS_|ERR_SSL_|ERR_OSSL_)|CERT|SIGNATURE|^UNABLE_TO_|^EPROTO$|^HOSTNAME_MISMATCH$/;
const MAX_CHAIN = 10;

function parseHost(text) {
  const match = HOST_PATTERN.exec(String(text));
  if (match === null) return null;
  const port = match[2] === undefined ? 443 : Number(match[2]);
  if (!(port >= 1 && port <= 65535)) return null;
  return { host: match[1], port };
}

/** The probes in order: the backend first, then the others as given. A string when an argument is wrong. */
function parseArgs(argv) {
  const probes = [];
  let backends = 0;
  for (let i = 0; i < argv.length; i++) {
    let role = 'backend';
    let value = argv[i];
    if (value === '--tls-only' || value === '--canary') {
      role = value.slice(2);
      value = argv[++i];
      if (value === undefined) return 'option ' + argv[i - 1] + ' needs a host';
    } else if (value.charAt(0) === '-') {
      return 'argument ' + (i + 1) + ' is not a known option';
    }
    const target = parseHost(value);
    if (target === null) return 'argument ' + (i + 1) + ' is not a host name with an optional :port';
    if (role === 'backend') backends++;
    probes.push({ role, host: target.host, port: target.port, path: role === 'backend' ? HEALTH_PATH : '/' });
  }
  if (backends !== 1) return 'name exactly one backend host';
  return probes.filter((p) => p.role === 'backend').concat(probes.filter((p) => p.role !== 'backend'));
}

function urlOf(probe) {
  return 'https://' + probe.host + (probe.port === 443 ? '' : ':' + probe.port) + probe.path;
}

function nameOf(name) {
  if (!name || typeof name !== 'object') return '?';
  const parts = [];
  ['CN', 'O'].forEach((key) => {
    if (name[key] !== undefined) parts.push(key + '=' + [].concat(name[key]).join('+'));
  });
  return parts.length > 0 ? parts.join(', ') : '?';
}

/** The certificates of getPeerCertificate(true), leaf first, each once (a root is its own issuer). */
function chainOf(cert) {
  const out = [];
  const seen = {};
  let c = cert;
  while (c && typeof c === 'object' && out.length < MAX_CHAIN) {
    const key = c.fingerprint256 || c.fingerprint;
    if (!key || seen[key]) break;
    seen[key] = true;
    out.push(c);
    c = c.issuerCertificate;
  }
  return out;
}

/** The calendar day (UTC) of a certificate date, or '?'. */
function dayOf(text) {
  const time = Date.parse(text);
  return isNaN(time) ? '?' : new Date(time).toISOString().slice(0, 10);
}

/** Whether a certificate names itself as its issuer (a self-signed leaf's issuer is its own subject). */
function isSelfIssued(c) {
  return c.issuerCertificate === c || JSON.stringify(c.subject) === JSON.stringify(c.issuer);
}

/** Prints a chain, leaf first. withholdLeaf: the leaf shows only its issuer and its validity in days. */
function printChain(title, chain, now, withholdLeaf) {
  console.log('  ' + title + ':');
  if (chain.length === 0) console.log('    (none)');
  chain.forEach((c, i) => {
    const from = Date.parse(c.valid_from);
    const to = Date.parse(c.valid_to);
    const dates = to < now ? '  EXPIRED' : from > now ? '  NOT YET VALID' : '';
    if (i === 0 && withholdLeaf) {
      const issuer = isSelfIssued(c) ? 'itself (self-signed, not shown)' : nameOf(c.issuer);
      console.log('    0  leaf (subject, altnames and fingerprint not shown)  <- issued by ' + issuer);
      console.log('       valid ' + dayOf(c.valid_from) + ' .. ' + dayOf(c.valid_to) + ' (days only)' + dates);
      return;
    }
    console.log('    ' + i + '  ' + nameOf(c.subject) + '  <- issued by ' + nameOf(c.issuer));
    console.log('       valid ' + c.valid_from + ' .. ' + c.valid_to + dates);
    console.log('       ' + (c.fingerprint256 ? 'sha256 ' + c.fingerprint256 : 'sha1 ' + c.fingerprint));
  });
}

function codeOf(error) {
  if (error && typeof error.code === 'string' && error.code !== '') return error.code;
  return '';
}

/** Whether the request failed on the certificate or the TLS handshake (the car's kinds `tls` and `clock`). */
function isTlsFailure(error) {
  const code = codeOf(error);
  if (code !== '') return TLS_CODE.test(code);
  // Node 8 reports a host name the certificate does not cover without a code (tls.checkServerIdentity)
  const message = error && typeof error.message === 'string' ? error.message : '';
  return !!(error && error.cert !== undefined) || /certificate|altnames|ssl|tls/i.test(message);
}

function abortRequest(req) {
  if (typeof req.abort === 'function') req.abort();
  else if (typeof req.destroy === 'function') req.destroy();
}

/** An error the probe makes itself: its message is the probe's own words and names nothing. */
function ownError(message, code) {
  const error = new Error(message);
  if (code !== undefined) error.code = code;
  error.fromProbe = true;
  return error;
}

/**
 * A host-name mismatch as Node 8.16.2 reports it (lib/tls.js checkServerIdentity): an Error without a code whose
 * message ("Hostname/IP doesn't match certificate's altnames: ...") and `reason` carry the certificate's names.
 */
function isNameMismatch(error) {
  if (!error) return false;
  if (typeof error.reason === 'string' && error.cert !== undefined) return true;
  return typeof error.message === 'string' && /altnames|Hostname\/IP|is not cert's CN/i.test(error.message);
}

/** A failure as the log shows it: for the backend only its code, since its message can name the host or its address. */
function failureText(probe, error) {
  const code = codeOf(error);
  if (probe.role !== 'backend' || (error && error.fromProbe === true)) {
    return (code || 'no code') + ': ' + (error && error.message ? String(error.message) : String(error));
  }
  if (code !== '') return code + ' (message not shown)';
  if (isNameMismatch(error)) return 'HOSTNAME_MISMATCH: the certificate does not name this host (its names are not shown)';
  return 'no code (message not shown)';
}

/** OpenSSL's verdict on the presented chain as the log shows it. Node 8 gives a host-name mismatch as its message. */
function verdictText(probe, socket) {
  if (socket.authorized) return 'verified';
  const verdict = String(socket.authorizationError);
  if (probe.role !== 'backend' || /^[A-Z0-9_]+$/.test(verdict)) return verdict;
  return isNameMismatch({ message: verdict }) ? 'HOSTNAME_MISMATCH (names not shown)' : '(not shown)';
}

/** One GET as the car makes it. done({ ok, status, protocol, cipher, chain } | { ok: false, error }). */
function verifiedGet(probe, done) {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
  let finished = false;
  let timer = null;
  let req = null;
  const finish = (result) => {
    if (finished) return;
    finished = true;
    if (timer !== null) clearTimeout(timer);
    if (!result.ok && req !== null) abortRequest(req);
    agent.destroy();
    done(result);
  };
  try {
    req = https.request({
      method: 'GET',
      hostname: probe.host,
      port: probe.port,
      path: probe.path,
      headers: { Accept: 'application/json' },
      agent,
    }, (res) => {
      const socket = res.socket;
      const chain = chainOf(socket.getPeerCertificate(true));
      const cipher = socket.getCipher();
      const protocol = typeof socket.getProtocol === 'function' ? socket.getProtocol() : null;
      res.on('data', () => undefined); // the reply is read and dropped
      res.on('error', (error) => finish({ ok: false, error }));
      res.on('aborted', () => finish({ ok: false, error: ownError('the reply was cut off') }));
      res.on('end', () => finish({ ok: true, status: res.statusCode, protocol, cipher: cipher && cipher.name, chain }));
    });
  } catch (error) {
    finish({ ok: false, error });
    return;
  }
  req.on('error', (error) => finish({ ok: false, error }));
  timer = setTimeout(() => finish({ ok: false, error: ownError('no reply within ' + TIMEOUT_MS + ' ms', 'timeout') }), TIMEOUT_MS);
  req.end();
}

/** The chain the server presents, read without verifying it, only to print it. done({ chain, verdict } | { problem }). */
function presentedChain(probe, done) {
  let finished = false;
  let socket = null;
  const finish = (result) => {
    if (finished) return;
    finished = true;
    if (socket !== null) socket.destroy();
    done(result);
  };
  const options = { host: probe.host, port: probe.port, rejectUnauthorized: false };
  if (net.isIP(probe.host) === 0) options.servername = probe.host;
  try {
    socket = tls.connect(options, () => {
      const chain = chainOf(socket.getPeerCertificate(true));
      finish({ chain, verdict: verdictText(probe, socket) });
    });
  } catch (error) {
    finish({ problem: failureText(probe, error) });
    return;
  }
  socket.on('error', (error) => finish({ problem: failureText(probe, error) }));
  socket.setTimeout(TIMEOUT_MS, () => finish({ problem: 'no handshake within ' + TIMEOUT_MS + ' ms' }));
}

function hint(code) {
  if (code === 'CERT_HAS_EXPIRED') {
    return 'a certificate in the chain is past its end date at the time of this run; if the leaf is still valid, the server sends an expired cross-sign or intermediate (the car reports this as `clock`, «Сертифікат сервера не прийнято…»)';
  }
  if (code === 'CERT_NOT_YET_VALID') return 'a certificate in the chain starts after the time of this run (the car reports this as `clock`)';
  if (code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' || code === 'UNABLE_TO_GET_ISSUER_CERT') {
    return 'the chain ends at a root Node 8.16.2 does not carry: the server must send a chain that ends at one of its roots (the car reports this as `tls`)';
  }
  return '';
}

function report(probe, result, now, next) {
  const label = probe.role === 'backend' ? 'backend' : probe.role === 'tls-only' ? 'must pass' : 'canary';
  console.log('');
  console.log('[' + label + '] GET ' + urlOf(probe));
  let passed = false;
  if (result.ok) {
    const okStatus = result.status >= 200 && result.status < 300;
    passed = probe.role === 'backend' ? okStatus : true;
    console.log('  ' + (passed ? 'OK' : 'FAIL') + '  verified TLS (' + (result.protocol || '?') + ', ' + (result.cipher || '?') + '), HTTP ' + result.status +
      (probe.role === 'backend' && !okStatus ? ': the backend answered, but not with 2xx' : ''));
    printChain('chain as verified', result.chain, now, probe.role === 'backend');
  } else {
    const code = codeOf(result.error);
    console.log('  FAIL  ' + failureText(probe, result.error));
    const why = hint(code);
    if (why !== '') console.log('  ' + why);
  }
  if (probe.role === 'canary') {
    // a canary's chain ends at a root the stock Node 8.16.2 store does not carry
    const canary = result.ok
      ? 'it passed: this runtime trusts roots the stock Node 8.16.2 store does not carry, so it is not the car\'s store'
      : isTlsFailure(result.error)
        ? 'its certificate was refused, as expected with the stock Node 8.16.2 root store'
        : 'it failed before the certificate check, so it says nothing about the root store';
    console.log('  (canary, never counts: ' + canary + ')');
  }
  if (result.ok || !isTlsFailure(result.error)) {
    next(passed);
    return;
  }
  presentedChain(probe, (seen) => {
    if (seen.problem !== undefined) console.log('  chain as presented: could not be read (' + seen.problem + ')');
    else printChain('chain as presented (read without verifying, for this report only; OpenSSL: ' + seen.verdict + ')', seen.chain, now, probe.role === 'backend');
    next(passed);
  });
}

function main(argv) {
  const probes = parseArgs(argv);
  if (typeof probes === 'string') {
    console.error('tls-probe: ' + probes);
    console.error('usage: node car/test/tls-probe.js <backend-host[:port]> [--tls-only <host[:port]>]... [--canary <host[:port]>]...');
    process.exitCode = 2;
    return;
  }
  const extra = process.env.NODE_EXTRA_CA_CERTS ? ' plus NODE_EXTRA_CA_CERTS (not the car\'s store)' : '';
  console.log('tls-probe on Node ' + process.version + ', OpenSSL ' + process.versions.openssl +
    '; Node\'s bundled root certificates' + extra + ', certificate checks on; time of this run ' + new Date().toISOString());
  const failed = [];
  const step = (i) => {
    if (i >= probes.length) {
      console.log('');
      if (failed.length === 0) {
        console.log('tls-probe: every required host passed');
      } else {
        console.log('tls-probe: FAILED: ' + failed.join(', '));
        process.exitCode = 1;
      }
      return;
    }
    const probe = probes[i];
    verifiedGet(probe, (result) => {
      report(probe, result, Date.now(), (passed) => {
        if (!passed && probe.role !== 'canary') failed.push(urlOf(probe));
        step(i + 1);
      });
    });
  };
  step(0);
}

main(process.argv.slice(2));
