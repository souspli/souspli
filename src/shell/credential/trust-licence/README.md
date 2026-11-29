# Licence issuers Souspli vouches for

A driving licence letter is verified against the certificate of the authority that issued the licence, and a letter must verify with no network, so these ship inside the app (`../trust.ts` inlines them as `LICENCE_ANCHORS`). They are a list apart from the state certificates in `../trust/`: a licence never verifies as a passport, and no certificate here is behind a zero-knowledge proof. **Adding one is a decision about whom every Souspli user trusts to issue licences**: record where it came from and how it was checked, as below.

## The Netherlands (RDW)

Country Signing CA certificates for the eDL application on Dutch driving licences (`CN=CSCA NL eDL, OU=RDW, O=State of the Netherlands, C=NL`). They are RDW's: a driving licence is not a travel document and is not in any passport master list.

All three keys are **RSA-4096**. The first signs with RSA PKCS#1 v1.5 (SHA-256), the second and third with **RSA-PSS** (SHA-256, salt 32).

| File | Kind | Key (SKI) | Signed by | Certificate validity | For licences issued |
|---|---|---|---|---|---|
| `csca-nl-edl-01.pem` | Self-signed CSCA, serial number 01 | `AE:D1:61:16…` | itself | 2014-06-03 → 2034-06-03 | 2014-11-14 to 2018-06-03 |
| `csca-nl-edl-02.pem` | Self-signed CSCA, serial number 02 | `6E:AA:73:BF…` | itself | 2018-04-11 → 2033-04-11 | 2018-06-04 to 2023-03-15 |
| `csca-nl-edl-03.pem` | Self-signed CSCA, serial number 03 | `5F:11:7C:96…` | itself | 2023-02-07 → 2038-02-07 | from 2023-03-16 |
| `link-01-to-02.pem` | Link certificate | `6E:AA:73:BF…` (02 key) | 01 key | 2018-05-14 → 2034-06-02 | |
| `link-02-to-03.pem` | Link certificate | `5F:11:7C:96…` (03 key) | 02 key | 2023-02-07 → 2033-04-11 | |

The issue dates are RDW's, from the page below.

### SHA-256 fingerprints

```
csca-nl-edl-01  C2B27277897E73A47AC21E6B50C287AE1AAE40998A400DC6A44BC247FFA60AAA
csca-nl-edl-02  5853968B022C22A16ECC51A90AF7E8361635B5A9AC57EBD58D8CDC64813CA7BD
csca-nl-edl-03  ADA0D5D162D09DF54691ADB97500C072163A1ACFFCC00C1944BEDA380DFF8737
link-01-to-02   C30F585841CD7B958185637AFFB468D13891428B7A2602781540A653C50A2C20
link-02-to-03   34DA38396CA49AEDE622C5DD83DF4F05FA6DD801C5CAD9DC480B0BF0343998E0
```

`sha256sum -c SHA256SUMS` in `netherlands/` checks the files themselves. Those hashes are of the PEM files, not the certificate fingerprints above. The files are RDW's certificates re-encoded as PEM; RDW ships two of them as DER.

### Provenance

Downloaded on 2026-11-29 from RDW's page [CSCA-certificaten en de Certificate Revocation List downloaden](https://www.rdw.nl/zakelijk/paginas/csca-certificaten-en-de-certificate-revocation-list-downloaden), archive `csca-nl-edl.7z` (SHA-256 `78690cd468d441e4f55d3ba865e3051e03bdfb7410e00f3481134a465eaae9a4`), over HTTPS.

Checks done:
1. **Every CSCA's self-signature verifies.**
2. **Each link certificate verifies against the previous CSCA** and carries the same public key as the next one.
3. **A real licence:** a Dutch licence's signer certificate (`CN=DS-03 NL eDL`, serial number 04, certificate serial `0353BA0AFE739137`, RSA-4096, valid 2025-09-09 → 2036-03-07) verifies against `csca-nl-edl-03` and fails against the other two. The licence's EF.SOD verifies under that signer, and its DG1 matches the hash in EF.SOD.
4. **Revocation:** RDW's current list (`http://www-diensten.rdw.nl/crl/cscanledl-01.crl`, issued 2026-11-02, next 2027-05-01) is signed by the 03 key and lists no revoked certificates.

Trust in these certificates rests on RDW's website alone: there is no second source here, such as a master list signed by another state. Compare the fingerprints with RDW through another channel before relying on them for anything that matters.
