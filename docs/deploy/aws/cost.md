# AWS sizing and cost

AWS costs are dominated by clone compute when used, and by a small fixed baseline when idle. Verify actual costs in AWS Cost Explorer after deployment.

## Fixed / baseline costs

| Resource                    | Idle cost shape                                                                                                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lambda API Function URL     | No always-on compute; pay per request and GB-second, on Graviton (arm64).                                                                                              |
| ECS Fargate CPU clone tasks | No idle task cost; pay only while tasks run.                                                                                                                           |
| ECS EC2 GPU capacity        | `voice_gpu_enabled=false` means no GPU ASG resources. When enabled, ASG desired/min is 0 but GPU instances can incur cost while running and during scale-in idle tail. |
| S3                          | Small storage cost for web/models/samples; samples/results expire after 1 day.                                                                                         |
| DynamoDB                    | On-demand billing plus small storage; TTL cleanup is async.                                                                                                            |
| SQS                         | Very low request cost at normal volume.                                                                                                                                |
| EventBridge Scheduler       | 1-minute sweep invokes Lambda; low cost.                                                                                                                               |
| Secrets Manager             | Fixed monthly cost per secret.                                                                                                                                         |
| CloudWatch Logs             | Ingestion/storage; retention is configured (14 days by default in Terraform).                                                                                          |
| CloudFront                  | Pay per request and data transfer; invalidation `/*` once per release is within free tier for normal use.                                                              |
| SES                         | Only with [clone-finished emails](/deploy/aws/notifications) turned on: about $0.10 per 1,000 emails, no monthly fee.                                                  |

## CPU clones

The Fargate CPU task is sized for the current worker path (4 vCPU / 16 GiB, 30 GiB ephemeral) and runs on Graviton (`voice_cpu_architecture = "ARM64"`), which costs about 6 to 15% less per clone than x86 (#112). CPU clone cost scales with task runtime. Use [Performance](/performance/) for measured timings; this page intentionally does not duplicate benchmark figures that are being updated by benchmark PRs.

## Enhancement jobs

[Enhancement](/api/enhance) jobs (#162) run on the same CPU task, never the GPU, and copy only the 8 MB DeepFilterNet3 model. A job runs for about a minute of start-up plus 2½ to 4 minutes per hour of audio, so even an hour-long recording takes only minutes of task time; [Voice enhancement](/performance/enhancement) has the measurements (#167) and why the GPU is not used. `remove_music` (#169) copies the 913 MB Mel-Band RoFormer checkpoint instead and runs at about four times the recording's length, so its five-minute limit means at most about 25 minutes of task time per job, a few US cents of Fargate.

## Optional GPU clones

GPU costs depend on instance type, cold starts, model copy/startup, generation speed, and the ECS scale-in idle tail. The Terraform defaults prefer `g4dn.xlarge`, then `g6.xlarge`, then `g5.xlarge`, but defaults and provisional estimates are not a substitute for measured AWS benchmarks.

For current GPU routing behavior and the status of GPU timing estimates, see [Performance › GPU routing](/performance/#aws-gpu-estimates). Chatterbox cold-start, generation-speed and break-even measurements are still needed before treating GPU as a cold-start performance option.

## Model startup tradeoff

AWS clone workers currently copy model files from S3 at task startup. This is simple and compatible with the current task layout, but it adds startup time and requires ephemeral storage. A Mountpoint-for-S3 comparison is tracked separately in [#104](https://github.com/Aja-s-Org/EchoForge/issues/104); no Mountpoint numbers are assumed here.
