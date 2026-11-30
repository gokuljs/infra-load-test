#!/bin/bash
set -euo pipefail

# The runner uses only Node built-ins. ethtool can show ENA allowance counters
# when diagnosing whether this load generator is the limiting machine.
dnf install -y nodejs24 ethtool

cat >/etc/security/limits.d/99-load-generator.conf <<'LIMITS'
ec2-user soft nofile 65535
ec2-user hard nofile 65535
LIMITS

node-24 --version >/var/log/load-generator-node-version
