import csca2012 from './trust/canada/csca-canada-2012.pem?raw'
import csca2017 from './trust/canada/csca-canada-2017.pem?raw'
import csca2022 from './trust/canada/csca-canada-2022.pem?raw'
import link2012to2017 from './trust/canada/link-2012-to-2017.pem?raw'
import link2017to2022 from './trust/canada/link-2017-to-2022.pem?raw'
import nl2014 from './trust/netherlands/csca-nl-2014.pem?raw'
import nl2017 from './trust/netherlands/csca-nl-2017.pem?raw'
import nl2018 from './trust/netherlands/csca-nl-2018.pem?raw'
import nl2021 from './trust/netherlands/csca-nl-2021.pem?raw'
import nl2024 from './trust/netherlands/csca-nl-2024.pem?raw'
import nlLink2014to2017 from './trust/netherlands/link-2014-to-2017.pem?raw'
import nlLink2017to2018 from './trust/netherlands/link-2017-to-2018.pem?raw'
import nlLink2018to2021 from './trust/netherlands/link-2018-to-2021.pem?raw'
import nlLink2021to2024 from './trust/netherlands/link-2021-to-2024.pem?raw'
import edl01 from './trust-licence/netherlands/csca-nl-edl-01.pem?raw'
import edl02 from './trust-licence/netherlands/csca-nl-edl-02.pem?raw'
import edl03 from './trust-licence/netherlands/csca-nl-edl-03.pem?raw'
import edlLink01to02 from './trust-licence/netherlands/link-01-to-02.pem?raw'
import edlLink02to03 from './trust-licence/netherlands/link-02-to-03.pem?raw'
import type { TrustAnchor } from './passport.js'

// ── The state certificates Souspli vouches for ───────────────────────────────
//
// A passport is only as verifiable as the issuing state's signing certificate
// (CSCA) is trustworthy, and a letter must verify with no network. So the
// certificates ship inside the app, inlined at build time, and the header names
// the one a passport chained to. Where each came from and how it was checked is
// in trust/README.md. Today this is Canada and the Netherlands: a passport of
// any other state reads as "cannot be checked", never as verified.

function pemToDer(pem: string): Uint8Array {
  const body = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '')
  return new Uint8Array(Buffer.from(body, 'base64'))
}

export const TRUST_ANCHORS: readonly TrustAnchor[] = [
  { name: 'Canada CSCA 2012', der: pemToDer(csca2012) },
  { name: 'Canada CSCA 2017', der: pemToDer(csca2017) },
  { name: 'Canada CSCA 2022', der: pemToDer(csca2022) },
  // A link certificate carries the next key, signed by the previous one.
  { name: 'Canada CSCA 2017', der: pemToDer(link2012to2017) },
  { name: 'Canada CSCA 2022', der: pemToDer(link2017to2022) },
  { name: 'Netherlands CSCA 2014', der: pemToDer(nl2014) },
  { name: 'Netherlands CSCA 2017', der: pemToDer(nl2017) },
  { name: 'Netherlands CSCA 2018', der: pemToDer(nl2018) },
  { name: 'Netherlands CSCA 2021', der: pemToDer(nl2021) },
  { name: 'Netherlands CSCA 2024', der: pemToDer(nl2024) },
  { name: 'Netherlands CSCA 2017', der: pemToDer(nlLink2014to2017) },
  { name: 'Netherlands CSCA 2018', der: pemToDer(nlLink2017to2018) },
  { name: 'Netherlands CSCA 2021', der: pemToDer(nlLink2018to2021) },
  { name: 'Netherlands CSCA 2024', der: pemToDer(nlLink2021to2024) }
]

// ── The licence issuers Souspli vouches for ──────────────────────────────────
//
// A driving licence is signed by its own issuer (in the Netherlands, RDW), under
// certificates that are not a state's passport certificates. They are a separate
// list on purpose: a licence never verifies as a passport, nor a passport as a
// licence, and no licence certificate is behind any zero-knowledge proof.
// Provenance is in trust-licence/README.md.
export const LICENCE_ANCHORS: readonly TrustAnchor[] = [
  { name: 'Netherlands driving licences, RDW certificate 01', der: pemToDer(edl01) },
  { name: 'Netherlands driving licences, RDW certificate 02', der: pemToDer(edl02) },
  { name: 'Netherlands driving licences, RDW certificate 03', der: pemToDer(edl03) },
  { name: 'Netherlands driving licences, RDW certificate 02', der: pemToDer(edlLink01to02) },
  { name: 'Netherlands driving licences, RDW certificate 03', der: pemToDer(edlLink02to03) }
]
