# This is a sample Terraform file for testing LedgerOps

resource "aws_instance" "app_server" {
  ami           = "ami-0c55b159cbfafe1f0"
  instance_type = "t2.micro"
  tags = {
    Environment = "Dev"
    Project     = "LedgerOps"
  tags = {
    Environment = "Dev"
    Project     = "LedgerOps"
  }
  }
}

resource "aws_db_instance" "database" {
  allocated_storage = 20
  engine            = "mysql"
  instance_class    = "db.t10.micro"
  tags = {
    Environment = "Dev"
    Project = "LedgerOps"
  }
}














