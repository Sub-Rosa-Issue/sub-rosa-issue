# Security Policy

## Supported Versions

Security fixes are applied to the active `main` branch (`0.1.x` workspace packages, Soroban contracts, keeper service, and web app) in `Sub-Rosa-Issue/sub-rosa-issue`.

| Version / Branch | Supported |
| --- | --- |
| `main` (`0.1.x`) | Yes |
| Older tags / forks | No |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue, pull request, or discussion for security vulnerabilities, and never include live Stellar secret keys, API tokens, `.env` files, or mainnet account seeds in public reports.

Report vulnerabilities privately using GitHub Private Vulnerability Reporting:

1. Open [Security Advisories](https://github.com/Sub-Rosa-Issue/sub-rosa-issue/security/advisories/new) on `Sub-Rosa-Issue/sub-rosa-issue`.
2. Include the affected component (for example `contracts/sub-rosa-round`, `@sub-rosa/sdk`, `@sub-rosa/tlock`, keeper service, or web frontend).
3. Provide clear reproduction steps, affected commits or branches, and potential impact (such as fund loss, bid leakage before round reveal, or keeper/signer compromise).

## Suspected Credential or Key Theft

If you suspect a Stellar signing key, keeper/relayer secret, GitHub token, or deployment credential has been exposed or compromised:

1. **Isolate:** Stop the affected keeper, relayer, or local process and disconnect any compromised host or CI runner from the network.
2. **Revoke:** Revoke or invalidate the exposed API tokens, GitHub Actions secrets, and any authorized session keys or contract signers immediately.
3. **Rotate from a clean machine:** Generate replacement Stellar keypairs and service credentials on a known-clean device, transfer remaining funds out of affected accounts if needed, and update runtime secrets without reusing old seeds.
4. **Preserve evidence:** Capture logs, git commit history, CI run artifacts, and Stellar transaction hashes/ledgers before wiping or rebuilding the compromised environment.

## Maintainer Response Checklist

- [ ] Acknowledge receipt of the private advisory and confirm scope.
- [ ] Reproduce and assess severity across contracts, SDK, tlock, and keeper services.
- [ ] Prepare and test a fix in a private temporary fork/branch before public disclosure.
- [ ] Rotate any exposed credentials or test keys if secrets were involved.
- [ ] Publish the fix and coordinate advisory disclosure once users and operators can upgrade.
