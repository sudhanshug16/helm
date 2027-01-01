#!/usr/bin/env bash
# Idempotent AWS EC2 + EFS One Zone (us-east-1) + S3 Cloud Pod host provisioner.
# Usage:
#   ./deploy/cloud-pods/provision-aws.sh --region us-east-1 --domain us-east-1.pods.noscrubs.dev --hub-ip 34.232.38.131
set -euo pipefail

REGION="us-east-1"
AZ=""
INSTANCE_TYPE="m7g.2xlarge"
VOLUME_GB="120"
DOMAIN=""
HUB_IP="34.232.38.131"
KEY_NAME=""
MAX_PODS="40"
SSH_CIDR=""
WITH_EFS="1"
EFS_ID=""
S3_BUCKET=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --region) REGION="$2"; shift 2 ;;
    --az) AZ="$2"; shift 2 ;;
    --instance-type) INSTANCE_TYPE="$2"; shift 2 ;;
    --volume-gb) VOLUME_GB="$2"; shift 2 ;;
    --domain) DOMAIN="$2"; shift 2 ;;
    --hub-ip) HUB_IP="$2"; shift 2 ;;
    --key-name) KEY_NAME="$2"; shift 2 ;;
    --max-pods) MAX_PODS="$2"; shift 2 ;;
    --ssh-cidr) SSH_CIDR="$2"; shift 2 ;;
    --efs-id) EFS_ID="$2"; shift 2 ;;
    --no-efs) WITH_EFS="0"; shift ;;
    --s3-bucket) S3_BUCKET="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,5p' "$0"
      exit 0
      ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

echo "==> Checking AWS identity (region=$REGION, type=$INSTANCE_TYPE, efs=$WITH_EFS)..."
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
echo "    AWS Account: $ACCOUNT_ID"

NAME="helm-cloud-host-${REGION}"
SG_NAME="helm-cloud-host-${REGION}-sg"
EFS_SG_NAME="helm-cloud-efs-${REGION}-sg"
KEY_NAME="${KEY_NAME:-helm-cloud-${REGION}}"
S3_BUCKET="${S3_BUCKET:-helm-sync-${ACCOUNT_ID}-${REGION}}"

# 1. Ensure private encrypted S3 bucket for Helm Hub synced blobs (20 GB/user quota).
if ! aws s3api head-bucket --bucket "$S3_BUCKET" --region "$REGION" >/dev/null 2>&1; then
  echo "==> Creating private encrypted S3 bucket s3://${S3_BUCKET} in ${REGION}..."
  if [[ "$REGION" == "us-east-1" ]]; then
    aws s3api create-bucket --bucket "$S3_BUCKET" --region "$REGION" >/dev/null
  else
    aws s3api create-bucket --bucket "$S3_BUCKET" --region "$REGION" \
      --create-bucket-configuration "LocationConstraint=${REGION}" >/dev/null
  fi
  aws s3api put-public-access-block --bucket "$S3_BUCKET" --region "$REGION" \
    --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
  aws s3api put-bucket-encryption --bucket "$S3_BUCKET" --region "$REGION" \
    --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
fi

# 2. Ensure SSH key pair in this region using local ~/.ssh/id_ed25519.pub or id_rsa.pub.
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

# 3. Default VPC, Subnet / AZ, and Security Group.
VPC_ID=$(aws ec2 describe-vpcs --region "$REGION" --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)
AZ="${AZ:-${REGION}a}"
SUBNET_ID=$(aws ec2 describe-subnets --region "$REGION" \
  --filters "Name=vpc-id,Values=${VPC_ID}" "Name=availability-zone,Values=${AZ}" \
  --query 'Subnets[0].SubnetId' --output text)
if [[ -z "$SUBNET_ID" || "$SUBNET_ID" == "None" ]]; then
  SUBNET_ID=$(aws ec2 describe-subnets --region "$REGION" --filters "Name=vpc-id,Values=${VPC_ID}" --query 'Subnets[0].SubnetId' --output text)
  AZ=$(aws ec2 describe-subnets --region "$REGION" --subnet-ids "$SUBNET_ID" --query 'Subnets[0].AvailabilityZone' --output text)
fi
echo "    VPC: $VPC_ID · Subnet: $SUBNET_ID · AZ: $AZ"

SG_ID=$(aws ec2 describe-security-groups --region "$REGION" --filters Name=group-name,Values="$SG_NAME" Name=vpc-id,Values="$VPC_ID" --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null || true)
if [[ -z "$SG_ID" || "$SG_ID" == "None" ]]; then
  echo "==> Creating Security Group $SG_NAME..."
  SG_ID=$(aws ec2 create-security-group --region "$REGION" --group-name "$SG_NAME" --description "Helm Cloud Pod Host ($REGION)" --vpc-id "$VPC_ID" --query GroupId --output text)
fi

MY_IP=$(curl -fsS https://checkip.amazonaws.com 2>/dev/null | tr -d '[:space:]' || true)
if [[ -z "$SSH_CIDR" ]]; then
  SSH_CIDR="${MY_IP:+${MY_IP}/32}"
  SSH_CIDR="${SSH_CIDR:-0.0.0.0/0}"
fi

aws ec2 authorize-security-group-ingress --region "$REGION" --group-id "$SG_ID" --protocol tcp --port 22 --cidr "$SSH_CIDR" >/dev/null 2>&1 || true
aws ec2 authorize-security-group-ingress --region "$REGION" --group-id "$SG_ID" --protocol tcp --port 80 --cidr 0.0.0.0/0 >/dev/null 2>&1 || true
aws ec2 authorize-security-group-ingress --region "$REGION" --group-id "$SG_ID" --protocol tcp --port 443 --cidr "${HUB_IP}/32" >/dev/null 2>&1 || true
if [[ -n "$MY_IP" ]]; then
  aws ec2 authorize-security-group-ingress --region "$REGION" --group-id "$SG_ID" --protocol tcp --port 443 --cidr "${MY_IP}/32" >/dev/null 2>&1 || true
fi

# 4. Ensure EFS One Zone (with 14-day Infrequent Access lifecycle) for elastic full-POSIX /workspace!
if [[ "$WITH_EFS" == "1" ]]; then
  EFS_SG_ID=$(aws ec2 describe-security-groups --region "$REGION" --filters Name=group-name,Values="$EFS_SG_NAME" Name=vpc-id,Values="$VPC_ID" --query 'SecurityGroups[0].GroupId' --output text 2>/dev/null || true)
  if [[ -z "$EFS_SG_ID" || "$EFS_SG_ID" == "None" ]]; then
    EFS_SG_ID=$(aws ec2 create-security-group --region "$REGION" --group-name "$EFS_SG_NAME" --description "Helm Cloud EFS ($REGION)" --vpc-id "$VPC_ID" --query GroupId --output text)
  fi
  aws ec2 authorize-security-group-ingress --region "$REGION" --group-id "$EFS_SG_ID" --protocol tcp --port 2049 --source-group "$SG_ID" >/dev/null 2>&1 || true

  if [[ -z "$EFS_ID" ]]; then
    EFS_ID=$(aws efs describe-file-systems --region "$REGION" \
      --query "FileSystems[?Name=='helm-workspaces-${REGION}'].FileSystemId | [0]" --output text 2>/dev/null || true)
  fi
  if [[ -z "$EFS_ID" || "$EFS_ID" == "None" ]]; then
    echo "==> Creating EFS One Zone filesystem helm-workspaces-${REGION} in ${AZ} (encrypted + 14d IA)..."
    EFS_ID=$(aws efs create-file-system --region "$REGION" \
      --creation-token "helm-workspaces-${REGION}" \
      --availability-zone-name "$AZ" \
      --encrypted \
      --tags "Key=Name,Value=helm-workspaces-${REGION}" "Key=Service,Value=helm-cloud-host" \
      --query FileSystemId --output text)
    echo "    EFS ID: $EFS_ID — waiting for available..."
    for _ in $(seq 1 30); do
      STATE=$(aws efs describe-file-systems --region "$REGION" --file-system-id "$EFS_ID" --query 'FileSystems[0].LifeCycleState' --output text)
      [[ "$STATE" == "available" ]] && break
      sleep 2
    done
    aws efs put-lifecycle-configuration --region "$REGION" --file-system-id "$EFS_ID" \
      --lifecycle-policies '[{"TransitionToIA":"AFTER_14_DAYS"},{"TransitionToPrimaryStorageClass":"AFTER_1_ACCESS"}]' >/dev/null
  fi

  MT_ID=$(aws efs describe-mount-targets --region "$REGION" --file-system-id "$EFS_ID" \
    --query "MountTargets[?SubnetId=='${SUBNET_ID}'].MountTargetId | [0]" --output text 2>/dev/null || true)
  if [[ -z "$MT_ID" || "$MT_ID" == "None" ]]; then
    echo "==> Creating EFS mount target in ${SUBNET_ID}..."
    aws efs create-mount-target --region "$REGION" --file-system-id "$EFS_ID" \
      --subnet-id "$SUBNET_ID" --security-groups "$EFS_SG_ID" >/dev/null
    for _ in $(seq 1 40); do
      MT_STATE=$(aws efs describe-mount-targets --region "$REGION" --file-system-id "$EFS_ID" --query 'MountTargets[0].LifeCycleState' --output text)
      [[ "$MT_STATE" == "available" ]] && break
      sleep 3
    done
  fi
  EFS_DNS="${EFS_ID}.efs.${REGION}.amazonaws.com"
  echo "    EFS Ready: ${EFS_ID} (${EFS_DNS})"
else
  EFS_DNS=""
fi

# 5. Resolve latest Ubuntu 24.04 ARM64 AMI (or x86_64 if non-Graviton instance type).
ARCH="arm64"
case "$INSTANCE_TYPE" in
  t3.*|m6i.*|m7i.*|c6i.*|c7i.*) ARCH="amd64" ;;
esac
AMI_ID=$(aws ssm get-parameter --region "$REGION" \
  --name "/aws/service/canonical/ubuntu/server/24.04/stable/current/${ARCH}/hvm/ebs-gp3/ami-id" \
  --query 'Parameter.Value' --output text)
echo "    Ubuntu 24.04 ($ARCH) AMI: $AMI_ID"

# 6. Find or launch EC2 instance.
INSTANCE_ID=$(aws ec2 describe-instances --region "$REGION" \
  --filters "Name=tag:Name,Values=${NAME}" "Name=instance-state-name,Values=pending,running,stopping,stopped" \
  --query 'Reservations[0].Instances[0].InstanceId' --output text 2>/dev/null || true)

if [[ -z "$INSTANCE_ID" || "$INSTANCE_ID" == "None" ]]; then
  echo "==> Launching $INSTANCE_TYPE ($NAME, ${VOLUME_GB} GB gp3) in $AZ..."
  USER_DATA=$(cat <<CLOUDINIT
#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates curl gnupg debian-keyring debian-archive-keyring apt-transport-https nfs-common
# Docker official repo
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
chmod a+r /etc/apt/keyrings/docker.gpg
echo "deb [arch=\$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu \$(. /etc/os-release && echo "\$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list
# Caddy official repo
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin caddy
usermod -aG docker ubuntu
mkdir -p /opt/helm /srv/helm-pods /var/lib/helm-cloud-agent /mnt/helm-efs
chown -R ubuntu:ubuntu /opt/helm
# Mount EFS One Zone for elastic full-POSIX per-user /workspace
if [[ -n "${EFS_DNS}" ]]; then
  echo "${EFS_DNS}:/ /mnt/helm-efs nfs4 nfsvers=4.1,rsize=1048576,wsize=1048576,hard,timeo=600,retrans=2,noresvport,_netdev 0 0" >> /etc/fstab
  mount -a || true
fi
# 4 GB swap cushion for browser spikes
if [[ ! -f /swapfile ]]; then
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
CLOUDINIT
)
  INSTANCE_ID=$(aws ec2 run-instances \
    --region "$REGION" \
    --subnet-id "$SUBNET_ID" \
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

# One hop: the host can read its instance's credentials, a pod's container can't.
aws ec2 modify-instance-metadata-options --region "$REGION" --instance-id "$INSTANCE_ID" \
  --http-tokens required --http-put-response-hop-limit 1 >/dev/null

PUBLIC_IP=$(aws ec2 describe-instances --region "$REGION" --instance-ids "$INSTANCE_ID" \
  --query 'Reservations[0].Instances[0].PublicIpAddress' --output text)

echo ""
echo "================================================================"
echo " Regional Cloud Pod Host Ready"
echo "   Region / AZ: ${REGION} / ${AZ}"
echo "   Instance:    ${INSTANCE_ID} (${INSTANCE_TYPE})"
echo "   Public IP:   ${PUBLIC_IP}"
echo "   EFS:         ${EFS_ID:-disabled} (${EFS_DNS:-local EBS}) -> /mnt/helm-efs"
echo "   S3 Bucket:   s3://${S3_BUCKET} (configure HELM_HUB_S3_BUCKET on Hub)"
echo "   Domain:      ${DOMAIN:-<point DNS A record to ${PUBLIC_IP}>}"
echo "================================================================"
echo ""
echo "Next steps:"
echo "  1. Point DNS A record ${DOMAIN:-${REGION}.pods.noscrubs.dev} -> ${PUBLIC_IP} (DNS-only / unproxied)"
echo "  2. Deploy the Cloud Pod image + agent to ubuntu@${PUBLIC_IP}:"
echo "     git archive HEAD -- package.json bun.lock tsconfig.base.json packages/protocol packages/core packages/daemon packages/hub apps/desktop/ardia-plugin/src/shared deploy/cloud-pods \\"
echo "       | ssh ubuntu@${PUBLIC_IP} 'tar -xf - -C /opt/helm && cd /opt/helm && sudo sh deploy/cloud-pods/firewall.sh && sudo install -m 644 deploy/cloud-pods/sysctl.conf /etc/sysctl.d/90-helm-pods.conf && sudo sysctl -q --system && docker build -t helm-cloud-pod:latest --build-arg HELM_BUILD_VERSION=$(git -C "$(dirname "$0")" describe --tags) -f deploy/cloud-pods/Dockerfile.pod . && HELM_CLOUD_REGION=${REGION} HELM_CLOUD_MAX_PODS=${MAX_PODS} HELM_CLOUD_WORKSPACES_ROOT=/mnt/helm-efs docker compose -f deploy/cloud-pods/docker-compose.yml up -d --build'"
echo "  3. Set HELM_HUB_S3_BUCKET=${S3_BUCKET} and HELM_HUB_S3_REGION=${REGION} in /opt/helm/deploy/hub/.env on helm.noscrubs.dev"
echo "  4. Register the host in Hub Dashboard -> Cloud Pods (https://helm.noscrubs.dev/dashboard#cloud)"
