import 'reflect-metadata'
import * as x509 from '@peculiar/x509'
import { X509Certificate, createPrivateKey, webcrypto } from 'node:crypto'
import { isIP } from 'node:net'

// ── The API's certificate ────────────────────────────────────────────────────
// Made here, signed by itself, and trusted by nobody until its owner copies it
// (or its fingerprint) to the client. That is the whole of the trust: there is
// no authority to ask, and a client that has the certificate is not fooled by
// another one however the names in it read.

export interface ApiCert {
  certPem: string
  keyPem: string
}

/** SHA-256 of the certificate, as `openssl x509 -fingerprint -sha256` and Node print it. */
export function certFingerprint(certPem: string): string {
  return new X509Certificate(certPem).fingerprint256
}

/** A new key and certificate, good for ten years, naming these hosts. */
export async function makeCert(hosts: string[]): Promise<ApiCert> {
  x509.cryptoProvider.set(webcrypto as never)
  const alg = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }
  const keys = await webcrypto.subtle.generateKey(alg, true, ['sign', 'verify'])
  const names = [...new Set(['localhost', '127.0.0.1', ...hosts])].map((h) => ({ type: isIP(h) ? ('ip' as const) : ('dns' as const), value: h }))
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: Buffer.from(webcrypto.getRandomValues(new Uint8Array(8))).toString('hex').replace(/^[89a-f]/, '7'),
    name: 'CN=Souspli API',
    notBefore: new Date(Date.now() - 86_400_000),
    notAfter: new Date(Date.now() + 3650 * 86_400_000),
    signingAlgorithm: alg,
    keys,
    extensions: [new x509.SubjectAlternativeNameExtension(names), new x509.BasicConstraintsExtension(false, undefined, true)]
  })
  const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey))
  const keyPem = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' }).export({ type: 'pkcs8', format: 'pem' }) as string
  return { certPem: cert.toString('pem'), keyPem }
}
