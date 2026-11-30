output "instance_id" {
  description = "EC2 instance ID of the disposable load generator."
  value       = aws_instance.generator.id
}

output "public_ip" {
  description = "Public IPv4 address used for SSH while the instance is running."
  value       = aws_instance.generator.public_ip
}

output "ssh_command" {
  description = "SSH command using the existing private key on the Mac."
  value       = "ssh -i ~/.ssh/node-test.pem ec2-user@${aws_instance.generator.public_ip}"
}
