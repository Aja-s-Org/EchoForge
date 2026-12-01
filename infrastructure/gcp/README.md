# EchoForge on GCP

Terraform for the Google Cloud deployment. It is currently torn down.

Documentation: [Deploy › Google Cloud](https://aja-s-org.github.io/EchoForge/deploy/gcp)

- [One-time setup](https://aja-s-org.github.io/EchoForge/deploy/setup)
- [Release and deploy](https://aja-s-org.github.io/EchoForge/deploy/release): pipeline, rollback, manual deploy, new model files
- [Storage and uploads](https://aja-s-org.github.io/EchoForge/deploy/storage), [Web sessions](https://aja-s-org.github.io/EchoForge/deploy/web-sessions), [Web hosting](https://aja-s-org.github.io/EchoForge/deploy/hosting)
- [GPU on Vertex AI](https://aja-s-org.github.io/EchoForge/deploy/gpu), [Sizing and cost](https://aja-s-org.github.io/EchoForge/deploy/cost)
- [Teardown](https://aja-s-org.github.io/EchoForge/deploy/teardown)

```bash
terraform init            # state is in gs://echoforge-tfstate-bf08ed2d
terraform plan -var image_tag="$(terraform output -raw image_tag)"
```
