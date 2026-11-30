# EC2 load generator

The existing `scripts/load-test.js` needs no npm packages. The EC2 instance installs Node.js 24; copy the runner files to its home directory after Terraform creates it. From the repository root on your Mac:

```sh
generator_ip=$(terraform -chdir=infra/load-generator output -raw public_ip)
scp -i ~/.ssh/node-test.pem scripts/load-test.js scripts/load-generator/run.sh scripts/load-generator/summarize.js "ec2-user@$generator_ip:~/"
ssh -i ~/.ssh/node-test.pem "ec2-user@$generator_ip"
```

On EC2, start the test yourself. The default is 100 seconds at 4,000 concurrent client requests against the Node.js ALB endpoint:

```sh
chmod +x ~/run.sh
~/run.sh
```

The runner prints the current results and saves `worker-1.log`, `summary.txt`, `client-before.txt`, `client-after.txt`, and `vmstat.log` under a timestamped directory in `~/load-tests/`. `~/load-tests/latest` points to the latest run. A nonzero exit means at least one request failed, a worker crashed, or a final summary is missing; the logs remain available.

To use four Node.js processes on the same EC2 instance, each with 1,000 concurrent requests, run `~/run.sh parallel`. The combined success and failure totals appear in `summary.txt`; each worker log has its own latency percentiles. For a gradual ramp, set `LOAD_DURATION=220 LOAD_RAMP_UP=120` before either command.

Download the latest summary from your Mac:

```sh
generator_ip=$(terraform -chdir=infra/load-generator output -raw public_ip)
scp -i ~/.ssh/node-test.pem "ec2-user@$generator_ip:~/load-tests/latest/summary.txt" ./ec2-load-summary.txt
```

When testing is finished, destroy the separate load-generator Terraform stack to stop EC2 charges:

```sh
terraform -chdir=infra/load-generator destroy
```
