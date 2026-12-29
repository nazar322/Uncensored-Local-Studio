// stable-diffusion.cpp targets one GPU. Other cards' free memory cannot be
// counted toward the selected card's budget.
export function imageDevice(data, backendType, options) {
  const type = !backendType || backendType === "auto" ? options?.defaultBackendType : backendType;
  if (type === "cuda") return data.gpus?.find(g => g.cuda_index === 0);
  const index = type === "vulkan" ? options?.vulkanDeviceIndex ?? 0 : 0;
  return data.gpus?.find(g => g.index === index);
}

export function imageMemoryWarning(model, telemetry, constraints, options) {
  if (!model || !telemetry || constraints.backendType === "cpu" || constraints.useGpu === false ||
      model.backendType === "openvino-npu" || model.format === "CoreML") return null;
  const device = imageDevice(telemetry, constraints.backendType, options);
  if (!/nvidia/i.test(device?.name || telemetry.gpu_name)) return null;
  const freeVramGb = telemetry.gpus?.length ? device?.vram_free_gb
    : telemetry.vram_free_gb ?? (telemetry.vram_total_gb - telemetry.vram_used_gb);
  const modelSizeGb = (Number(model.sizeBytes) + (Number(model.componentBytes) || 0)) / (1024 ** 3);
  // File sizes estimate the all-GPU footprint. The engine can offload
  // multi-file models to RAM, so this is advisory even on small cards.
  if (!(modelSizeGb > 0) || !Number.isFinite(freeVramGb) || modelSizeGb + 0.8 <= freeVramGb) return null;
  return {
    modelId: model.filename, modelSizeGb, freeVramGb,
    totalVramGb: device?.vram_total_gb ?? telemetry.vram_total_gb,
    multiFile: model.componentBytes > 0,
  };
}

export function offloadMessage({ modelSizeGb, freeVramGb }) {
  return `The model and its components total ${modelSizeGb.toFixed(1)} GiB on disk. The selected GPU has ${freeVramGb.toFixed(1)} GiB free. The engine may move some weights to system RAM, which can slow generation. Actual memory use also depends on image size.`;
}
