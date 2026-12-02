locals {
  # Keeping the zone list as a variable (rather than an aws_availability_zones
  # data source) also lets `terraform plan` run without AWS credentials.
  availability_zones = length(var.availability_zones) > 0 ? var.availability_zones : ["${var.aws_region}a", "${var.aws_region}b"]
}

# A dedicated VPC with two public subnets. There is deliberately no NAT
# gateway: tasks get public IPs, and the free S3 and DynamoDB gateway
# endpoints keep that traffic on the AWS network. See README.md.
resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = {
    Name = "${var.app_name}-vpc"
  }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id

  tags = {
    Name = "${var.app_name}-igw"
  }
}

resource "aws_subnet" "public" {
  count = length(local.availability_zones)

  vpc_id                  = aws_vpc.main.id
  cidr_block              = cidrsubnet(var.vpc_cidr, 8, count.index)
  availability_zone       = local.availability_zones[count.index]
  map_public_ip_on_launch = true

  tags = {
    Name = "${var.app_name}-public-${local.availability_zones[count.index]}"
    Tier = "public"
  }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }

  tags = {
    Name = "${var.app_name}-public"
  }
}

resource "aws_route_table_association" "public" {
  count = length(aws_subnet.public)

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# Gateway endpoints are free. They keep S3 (samples, models, Terraform state
# from inside the VPC) and DynamoDB (job and session records, #74) traffic off
# the internet path without the hourly cost of interface endpoints or NAT.
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.main.id
  service_name      = "com.amazonaws.${var.aws_region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.public.id]

  tags = {
    Name = "${var.app_name}-s3-gateway"
  }
}

resource "aws_vpc_endpoint" "dynamodb" {
  vpc_id            = aws_vpc.main.id
  service_name      = "com.amazonaws.${var.aws_region}.dynamodb"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.public.id]

  tags = {
    Name = "${var.app_name}-dynamodb-gateway"
  }
}

# Clone workers only ever start work from a queue or an internal API call, so
# this group has no ingress rules at all. Egress is open for ECR, S3,
# DynamoDB, SQS, CloudWatch Logs and Secrets Manager; the gateway endpoints
# above carry S3 and DynamoDB traffic.
resource "aws_security_group" "worker" {
  name        = "${var.app_name}-worker"
  description = "EchoForge clone workers: no inbound traffic"
  vpc_id      = aws_vpc.main.id

  egress {
    description = "Outbound to AWS APIs and the internet"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name = "${var.app_name}-worker"
  }

  lifecycle {
    create_before_destroy = true
  }
}
