# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately to [security@arkor.ai](mailto:security@arkor.ai).
Keep the details out of public issues and pull requests.

Include the Phinbel version or commit, the affected dependency and version, what an attacker could
do and how to reproduce the problem. Mention whether it affects the build machine or the deployed
Worker. Remove tokens, account identifiers and other private data from logs and examples.

## Applying fixes

Phinbel runs at build time. After updating to a fixed version, rebuild and redeploy affected
Workers so that the replacement code reaches the running application.
