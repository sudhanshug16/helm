#!/usr/bin/env bash
# Idempotent AWS EC2 regional Cloud Pod host provisioner.
# Usage:
#   ./deploy/cloud-pods/provision-aws.sh --region ap-south-1 --domain ap-south-1.pods.noscrubs.dev --hub-ip 34.232.38.131
#   ./deploy/cloud-pods/provision-aws.sh --region us-east-1  --domain us-east-1.pods.noscrubs.dev  --hub-ip 34.232.38.131
set -euo pipefail

REGION="us-east-1"
INSTANCE_TYPE="m7g.2xlarge"
VOLUME_GB="200"
DOMAIN=""
HUB_IP="34.232.38.131"
KEY_NAME=""
MAX_PODS="40"
SSH_CIDR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --region) REGION="$2"; shift 2 ;;
    --instance-type) INSTANCE_TYPE="$2"; shift 2 ;;
    --volume-gb) VOLUME_GB="$2"; shift 2 ;;
    --domain) DOMAIN="$2"; shift 2 ;;
    --hub-ip) HUB_IP="$2"; shift 2 ;;
    --key-name) KEY_NAME="$2"; shift 2 ;;
    --max-pods) MAX_PODS="$2"; shift 2 ;;
    --ssh-cidr) SSH_CIDR="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,6p' "$0"
      exit 0
      ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

echo "==> Checking AWS identity (region=$REGION, type=$INSTANCE_TYPE)..."
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
echo "    AWS Account: $ACCOUNT_ID"

NAME="helm-cloud-host-${REGION}"
SG_NAME="helm-cloud-host-${REGION}-sg"
KEY_NAME="${KEY_NAME:-helm-cloud-${REGION}}"

# 1. Ensure SSH key pair in this region using local ~/.ssh/id_rsa.pub (or id_ed25519.pub).
PUBKEY=""
for candidate in "$HOME/.ssh/id_ed25519.pub" "$HOME/.ssh/id_rsa.pub"; do
  if [[ -f "$candidate" ]]; then PUBKEY="$candidate"; break; fi
done
if ! aws ec2 describe-key-pairs --region "$REGION" --key-names "$KEY_NAME" >/dev/null 2>&1; then
  if [[ -z "$PUBKEY" ]]; then
    echo "ERROR: No local SSH public key found at ~/.ssh/id_ed25519.pub or ~/.ssh/id_rsa.pub" >&2
    exit 1
  fi
  echo "==> Importing SSH public key $PUBKEY as $KEY_NAME in $REGION..."
  aws ec2 import-key-pair --region "$REGION" --key-name "$KEY_NAME" --public-key-material "fileb://$PUBKEY" >/dev/null
fi

# 2. Ensure Security Group (443 from Hub IP + Let's Encrypt HTTP-01 on 80 + SSH).
VPC_ID=$(aws ec2 describe-vpcs --region "$REGION" --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)
SG_ID=$(aws ec2 describe-security-groups --region "$REGION" --filters Name=group-name,Values="$SG_NAME" Name=vpc-id,Values="$VPC_ID" --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null || true)
if [[ -z "$SG_ID" || "$SG_ID" == "None" ]]; then
  echo "==> Creating Security Group $SG_NAME..."
  SG_ID=$(aws ec2 create-security-group --region "$REGION" --group-name "$SG_NAME" --description "Helm Cloud Pod Host ($REGION)" --vpc-id "$VPC_ID" --query GroupId --output text)
fi

if [[ -z "$SSH_CIDR" ]]; then
  MY_IP=$(curl -fsS https://checkip.amazonaws.com 2>/dev/null | tr -d '[:space:]' || true)
  SSH_CIDR="${MY_IP:+${MY_IP}/32}"
  SSH_CIDR="${SSH_CIDR:-0.0.0.0/0}"
fi

aws ec2 authorize-security-group-ingress --region "$REGION" --group-id "$SG_ID" --protocol tcp --port 22 --cidr "$SSH_CIDR" >/dev/null 2>&1 || true
aws ec2 authorize-security-group-ingress --region "$REGION" --group-id "$SG_ID" --protocol tcp --port 80 --cidr 0.0.0.0/0 >/dev/null 2>&1 || true
aws ec2 authorize-security-group-ingress --region "$REGION" --group-id "$SG_ID" --protocol tcp --port 443 --cidr "${HUB_IP}/32" >/dev/null 2>&1 || true
if [[ -n "$MY_IP" ]]; then
  aws ec2 authorize-security-group-ingress --region "$REGION" --group-id "$SG_ID" --protocol tcp --port 443 --cidr "${MY_IP}/32" >/dev/null 2>&1 || true
fi

# 3. Resolve latest Ubuntu 24.04 ARM64 AMI (or x86_64 if non-Graviton instance type).
ARCH="arm64"
case "$INSTANCE_TYPE" in
  t3.*|m6i.*|m7i.*|c6i.*|c7i.*) ARCH="amd64" ;;
esac
AMI_ID=$(aws ssm get-parameter --region "$REGION" \
  --name "/aws/service/canonical/ubuntu/server/24.04/stable/current/${ARCH}/hvm/ebs-gp3/ami-id" \
  --query 'Parameter.Value' --output text)
echo "    Ubuntu 24.04 ($ARCH) AMI: $AMI_ID"

# 4. Find or launch EC2 instance.
INSTANCE_ID=$(aws ec2 describe-instances --region "$REGION" \
  --filters "Name=tag:Name,Values=${NAME}" "Name=instance-state-name,Values=pending,running,stopping,stopped" \
  --query 'Reservations[0].Instances[0].InstanceId' --output text 2>/dev/null || true)

if [[ -z "$INSTANCE_ID" || "$INSTANCE_ID" == "None" ]]; then
  echo "==> Launching $INSTANCE_TYPE ($NAME, ${VOLUME_GB} GB gp3) in $REGION..."
  USER_DATA=$(cat <<'CLOUDINIT'
#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates curl gnupg debian-keyring debian-archive-keyring apt-transport-https
# Docker official repo
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
chmod a+r /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list
# Caddy official repo
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin caddy
usermod -aG docker ubuntu
mkdir -p /opt/helm /srv/helm-pods /var/lib/helm-cloud-agent
chown -R ubuntu:ubuntu /opt/helm
# 4 GB swap cushion for browser spikes
if [[ ! -f /swapfile ]]; then
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
CLOUDINIT
)
  INSTANCE_ID=$(aws ec2 run-instances \
    --region "$REGION" \
    --image-id "$AMI_ID" \
    --instance-type "$INSTANCE_TYPE" \
    --key-name "$KEY_NAME" \
    --security-group-ids "$SG_ID" \
    --block-device-mappings "DeviceName=/dev/sda1,Ebs={VolumeSize=${VOLUME_GB},VolumeType=gp3,DeleteOnTermination=false,Encrypted=true}" \
    --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=${NAME}},{Key=Service,Value=helm-cloud-host},{Key=Region,Value=${REGION}}]" \
    --user-data "$USER_DATA" \
    --query 'Instances[0].InstanceId' --output text)
  echo "    Launched instance: $INSTANCE_ID — waiting for running state..."
  aws ec2 wait instance-running --region "$REGION" --instance-ids "$INSTANCE_ID"
fi

PUBLIC_IP=$(aws ec2 describe-instances --region "$REGION" --instance-ids "$INSTANCE_ID" \
  --query 'Reservations[0].Instances[0].PublicIpAddress' --output text)

echo ""
echo "================================================================"
echo " Regional Cloud Pod Host Ready"
echo "   Region:      $REGION"
echo "   Instance:    $INSTANCE_ID ($INSTANCE_TYPE)"
echo "   Public IP:   $PUBLIC_IP"
echo "   Domain:      ${DOMAIN:-<point DNS A record to $PUBLIC_IP>}"
echo "================================================================"
echo ""
echo "Next steps:"
echo "  1. Point DNS A record ${DOMAIN:-<region>.pods.noscrubs.dev} -> ${PUBLIC_IP} (DNS-only / unproxied)"
echo "  2. Deploy the Cloud Pod image + agent to ubuntu@${PUBLIC_IP}:"
echo "     git archive HEAD -- package.json bun.lock tsconfig.base.json packages/protocol packages/core packages/daemon packages/hub deploy/cloud-pods \\"
echo "       | ssh ubuntu@${PUBLIC_IP} 'tar -xf - -C /opt/helm && cd /opt/helm && docker build -t helm-cloud-pod:latest -f deploy/cloud-pods/Dockerfile.pod . && HELM_CLOUD_REGION=${REGION} HELM_CLOUD_MAX_PODS=${MAX_PODS} docker compose -f deploy/cloud-pods/docker-compose.yml up -d --build'"
echo "  3. Configure Caddy TLS on ubuntu@${PUBLIC_IP} (/etc/caddy/Caddyfile) -> reverse_proxy 127.0.0.1:4444"
echo "  4. Read the agent token: ssh ubuntu@${PUBLIC_IP} 'sudo cat /var/lib/helm-cloud-agent/agent-token.txt'"
echo "  5. Register the host in Hub Dashboard -> Cloud Pods (https://helm.noscrubs.dev/dashboard#cloud)"
