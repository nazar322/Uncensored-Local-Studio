<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/logo/mark-on-dark.svg" />
    <img src="assets/branding/logo/mark.svg" alt="Uncensored Local Studio logo" width="120" height="120" />
  </picture>
</p>

<h1 align="center">Uncensored Local Studio</h1>

<p align="center">
  Run GGUF chat models, generate images, transcribe audio and turn text into speech on your own computer.
</p>

<p align="center">
  <a href="#getting-started">Quick start</a> ·
  <a href="#api-server">API Server</a> ·
  <a href="#text-models">GGUF models</a> ·
  <a href="#qwen4-on-a-gtx-1080-max-q">Qwen4 benchmarks</a> ·
  <a href="#supported-models">Other models</a> ·
  <a href="#updating-an-existing-installation">Updating</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#troubleshooting">Troubleshooting</a>
</p>

**Uncensored Local Studio (ULS)** is a fork of [Tech Jarves' Portable Local Studio](https://github.com/techjarves/Portable-Local-Studio) for Windows, Linux and Apple Silicon Macs. It runs both standard and uncensored GGUF models on consumer hardware. The weights and chat template determine how a model responds.

- **Download one quantization** and ULS collects every required GGUF part. Add a vision projector only if you need image input.
- **Tune each model separately.** Preview memory use, choose a [context size](#context-size), adjust [reasoning](#reasoning-in-chat) or [compare launch settings](#optimize-a-text-model) on your hardware.
- **Run Qwen4 from an SSD.** The pinned [llama.cpp `b13415` build](scripts/config/llm-backends.json) reads the Engram embedding table on demand.
- **Work with documents.** Attach text, code or PDFs to chat. Use **PDF** to export a conversation once generation finishes.

Inference runs locally once the runtimes and weights are installed. First-time setup, downloads, updates and optional web search use the network. Web search sends queries to DuckDuckGo.

## Getting started

[Download the fork as a ZIP](https://github.com/nazar322/Uncensored-Local-Studio/archive/refs/heads/main.zip) and extract it to a writable folder, or clone it with Git.

```sh
git clone https://github.com/nazar322/Uncensored-Local-Studio.git
cd Uncensored-Local-Studio
```

> [!IMPORTANT]
> Check that ports `8080` and `10086` are free before starting. The launchers can stop existing processes on these backend ports. Set `LLM_PORT` to change the text backend port.

Run the launcher from the project folder. On first launch, follow the prompts to install portable Node.js, set up the backends and build the web interface. Keep the terminal open.

| Platform | Launch |
| --- | --- |
| Windows 10 or 11 (x64) | Double-click `windows.bat`. |
| Linux (x86-64) | Run `chmod +x linux.sh && ./linux.sh` in a terminal. |
| macOS (Apple Silicon) | Run `chmod +x mac.sh && ./mac.sh` in Terminal. |

Open the address printed by the launcher, usually [http://localhost:1420](http://localhost:1420). See [hardware and acceleration](#hardware-and-acceleration) for Linux dependencies and optional backends.

### Start your first chat

1. Open **Models → Text**. Pick a model from the library, or select **Add model** and paste a public Hugging Face repository or GGUF file URL. For a pasted URL, select **Choose files**.
2. In **Download model**, choose a **Quantization**. If the vision option appears, choose **Text only** or a matching projector. Review **Required files** and free disk space, then select **Download**.
3. Under **On this computer**, select **Load**. Newly added models start in **Automatic** mode.
4. Open **New chat** and send a prompt. For text extraction from PDFs, a text model is enough. Image attachments require a compatible vision model and projector.

Already have the weights? Put text GGUFs in `app/llm-models/` or [link them in place](#single-and-split-gguf-files). Image checkpoints go in `app/models/`.

## API Server

Use the current text model in an OpenAI-compatible client while keeping the ULS chat open.

1. Load a model in **Models → Text**, then open **API Server** in the sidebar.
2. For local use, choose **This computer only** under **Access**, choose a free port and select **Start server**. For remote use, see [network access](#api-keys-and-network-access).
3. Copy **Base URL** (initially `http://127.0.0.1:10087/v1`) and **Model ID** into the client. If the client requires an API key and you have no keys in ULS, enter `local`.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v1/models` | List the loaded text model and its current token limits |
| POST | `/v1/chat/completions` | Send chat messages, optionally with `"stream": true` |
| POST | `/v1/completions` | Complete a text prompt |

**Stop server** closes the client port and leaves your model loaded. The server follows model changes and returns HTTP 503 while no model is ready or optimization is running. ULS remembers the last successful port and starts each session with API sharing off.

### Parallel requests and slow responses

Open **API Server → Parallel slots → Custom → Performance** for the loaded model. Set **Parallel slots** and choose **Save & reload** when the model is idle. Reloading interrupts active requests. **Settings → Text generation → Parallel slots** sets the global preference for 1–16 concurrent requests, including models in Automatic mode. The default is 1.

The context setting is a total budget. With 262,144 tokens and two dedicated slots, each request has about 131,072 tokens for input and output together. Four slots give about 65,536 each. With `--kv-unified`, concurrent requests share a common cache. Check the actual size after loading and refresh the external client's model list. More slots can reduce waiting but can also slow individual requests or increase memory use.

**API Server → Model activity** samples llama.cpp about every two seconds while the page is open. **Busy slots** includes studio chats. **Queued** counts requests deferred by llama.cpp. **API in flight** counts open client requests to the shared port, including uploads and streams. A dash means a value is unavailable. GPU utilization and RAM/VRAM readings are system-wide.

**API requests** keeps the latest 40 completed requests in memory until ULS exits. Expand a row to see timings, observed queue peaks, reported token counts and errors. **Headers** measures the time from request arrival to the upstream HTTP headers. **First token** measures the first streaming output, including reasoning and tool calls. A single JSON response has no observable first-token time. Timing and usage fields depend on what the backend reports.

| Observation during a slowdown | What to check |
| --- | --- |
| All slots busy and Queued above zero | Other requests are waiting. Compare one and two slots with the same workload. |
| Processed increases while Generated stays at zero | The model is still reading input. Compare a shorter prompt and check cache hits. |
| Generated increases while the client waits for headers | A non-streaming request may be waiting for a full reply. Check the client's streaming mode. |
| Client disconnected before headers | Compare elapsed time with the client's timeout and check queue samples for the same interval. |
| Little token progress with nearly full memory | Check the selected backend, GPU layers and memory pressure. Check llama-server logs for load failures or CPU fallback. |

Queue samples cover the whole model. They cannot identify which individual request holds a slot. Use request IDs and timestamps to correlate the two logs. Long requests trigger periodic progress and resource summaries even with the dashboard closed.

After a timeout, select **Export diagnostics** on **API Server** before restarting ULS. The JSON report includes active requests, the last 40 completed requests, current model settings and up to 120 samples of slot progress, queue depth and memory use. ULS takes the first sample after about three seconds of activity and subsequent samples about every 15 seconds. It keeps them in memory and creates a download only on request. The report excludes API keys, addresses, prompts and replies.

### Server logs

In **API Server → Logging**, choose **Console** (default), **File**, or **Console + file** independently for API requests and llama-server. Select **Save logging**. Destinations change immediately. Reload the model to apply a new llama.cpp level. **Info** is the default. **Trace** and **Debug** can include private data in native output, so use them briefly.

| Source | Console prefix | Optional file on the ULS host |
| --- | --- | --- |
| API server | `[api-server]` | `app/logs/api-server.log` |
| llama-server | `[llm]`, `[llm-err]` | `app/logs/llama-server.log` |

Console mode creates no log files. ULS batches file writes asynchronously and rotates each file at 10 MiB, keeping the prior file with a `.1` suffix. On a write failure, ULS switches the affected source to the console and shows a warning. Save again to retry. Only logging preferences go into `app/config/server-logging.json`. API request records omit keys, headers, query strings, prompts and replies.

### Model metadata

`GET /v1/models` keeps llama.cpp's model metadata and publishes the same token limits under several field names in each `data[]` entry. Clients can read the fields they support from the same URL.

| Limit | Fields |
| --- | --- |
| Active context window | `context_window`, `context_length`, `max_model_len`, `limit.context`, `top_provider.context_length` |
| Output ceiling | `max_output_tokens`, `limit.output`, `top_provider.max_completion_tokens` |

For example, if a model trained with 131,072 tokens runs with a 32,768-token window, the context fields report `32768`. ULS reads the running slot's `meta.n_ctx` or the slot size recorded at load time. The training length stays in `meta.n_ctx_train`.

ULS launches llama.cpp with context shifting off. Input and output share one window. The output ceiling is the smaller of the window and any separate output limit reported by the backend. The prompt reduces the space left for a reply. The studio's **Max response tokens** setting applies to chat in ULS. External clients can select their own limits.

Refresh the client's model list after reloading a model with a different window. ARX uses the detected size for new profiles. For an existing profile, select **Use 32K (From API)** or the corresponding detected size and save the profile.

### API keys and network access

Enter a name and select **Create key**. Copy the key before leaving the page. ULS stores a hash in `app/config/api-server.json` and shows the full key only once. Creating the first key immediately requires `Authorization: Bearer <key>` on every request to this port. Use **Revoke** to remove a client's key. Revoking the last key stops the API server.

For a client running in **Docker Desktop** on the same computer, keep **Access** set to **This computer only**. Set the client's **Base URL** to `http://host.docker.internal:10087/v1` (adjust the port if needed) and use a key created in ULS. Requests to `host.docker.internal` always require a valid ULS key.

To connect another device, stop the API server, create a key, select the private IPv4 address of your network under **Access**, then start the server. Use the displayed LAN address and key on the other device. Choose a trusted network because HTTP sends keys and messages without encryption.

The API server defaults to the studio's `UAIS_HOST` address (`127.0.0.1` when unset). On a Linux server, `UAIS_HOST=0.0.0.0 ./linux.sh` lets you manage the API from the dashboard at the server's IP address. Choose **Same as studio (0.0.0.0)**, create a key and select **Start server** to listen on all IPv4 interfaces. The **Base URL** uses the IP you opened in the browser. To listen on a single interface, set `UAIS_HOST` to its IP instead.

**Restrict both ports to trusted clients before enabling remote access.** The dashboard (default `1420`) has no login. Anyone who can reach it can manage the server and create keys. The API port (default `10087`) requires a key for network access. Use a VPN or encrypted tunnel on untrusted networks.

These controls apply to the selected API port. The studio UI (normally `1420`) and the internal llama.cpp port (normally `10086`) stay separate. The internal port remains accessible to programs on this computer without a ULS API key.

## Text models

### Single and split GGUF files

A single-file quantization needs one GGUF. A split quantization needs **every numbered part**. For example, these two files make up one model in the library.

```text
app/llm-models/
├── Qwen4-35B-A3B-UD-IQ2_XS-00001-of-00002.gguf
└── Qwen4-35B-A3B-UD-IQ2_XS-00002-of-00002.gguf
```

- **Hugging Face** — a link to any numbered part selects the whole set from one repository revision. On retry, ULS checks file sizes and SHA-256 hashes when available and reuses completed parts.
- **Local files** — keep all parts together with their original names. In **Add model → Use a file where it is**, select any part. For **Import a copy**, select every part. ULS opens the first file with llama.cpp and blocks loading if any part is missing.
- **Vision** — a matching `mmproj` file is optional for text chat. You can add it later and reload the model to enable image input.

### Per-model launch settings

Open **Models → Text → ⋯ → Model properties** next to an installed model. Chat and Models use the same profile. All parts of a split GGUF share one profile, keyed by the first filename.

| Mode | How it works |
| --- | --- |
| **Automatic** | Default for new models. ULS picks a backend and context size based on the model and hardware, and lets llama.cpp fit GPU layers to available VRAM. |
| **Global settings** | Follows **Settings → Text generation**. Existing models keep this default on upgrade. Saved profiles take precedence. |
| **Custom** | Overrides the fields you change for this model. Unset fields inherit global values. |

**Preview launch command** shows the planned command. Open properties after loading to compare it with **Currently running command** if the backend or port changed.

- **Save** applies launch settings the next time you load the model. **Save & load** or **Save & reload** applies them immediately.
- **Restore last working settings** brings back the last successful launch profile. **Reset** restores the model's default mode and clears the reasoning limit. Save to keep either change.
- **Custom → Advanced → Additional llama.cpp arguments** accepts flags listed under **Supported arguments**. For example, `--fit-target 1024` asks llama.cpp to leave 1,024 MiB of GPU memory free when fitting. Separate flags with spaces or line breaks. ULS validates the values and manages model paths, networking and flags with dedicated controls.

### GPU monitoring

The sidebar shows system RAM and combined VRAM usage. With multiple GPUs, select the device name to see each card's index, used and free memory, utilization and temperature. A dash means the driver did not report that value. ULS uses one NVIDIA query for all cards and falls back to a single llama.cpp device list when needed.

The sidebar reports the physical cards visible to `nvidia-smi`. Text model previews and Optimize use the devices reported by the selected llama.cpp backend. For example, setting `CUDA_VISIBLE_DEVICES=1` before starting ULS can leave both cards in the sidebar while the CUDA backend uses just the second card as `CUDA0`. UUIDs from `nvidia-smi -L` can also be used.

Each GPU has its own memory space. Two 16 GiB cards can hold parts of the same model, but a layer or buffer still has to fit on its assigned device. Keep GPU layers on Auto to let llama.cpp choose the split. The model preview lists usable memory after reserves in logical device order. For example, `--fit-target 1024,1536` requests different margins on the first and second devices.

`GET /api/telemetry` and `GET /api/hardware-specs` retain the existing summary fields and expose a `gpus` array. Memory fields ending in `_gb` use binary units. Per-card missing values are `null`. When `vram_partial` is true, each memory total includes only the available readings for that field. Free VRAM can be less than total minus used because the driver reserves memory.

### Context size

The context window holds the prompt, conversation history, attachments, thinking and final answer. In **Settings → Text generation → Context size**, choose **Auto**, a preset (**8K**, **16K**, **32K**, **64K**, **128K**, **256K**, **512K** or **1M**) or **Custom** for any whole number from 512 to 1,048,576 tokens.

**Estimate for** previews the global settings for an installed model without loading it or changing its profile. Check the planned length, the model's native limit, the estimated KV cache and any memory warnings. A large window can fit in memory and still take minutes to fill.

To override the window for one model, open **Model properties → Custom → Performance**. **Use global** follows future global changes. **Auto** calculates a window for this model even if the global value is fixed. Models in **Automatic** mode already choose their own window.

<details>
<summary>How Auto estimates memory and how to inspect the launch API</summary>

ULS reads the training context from GGUF metadata and estimates memory for the weights, selected vision projector, key and value caches at their respective precisions, and recurrent state. For Qwen4, the estimate includes the indexer cache and discounts the Engram tensor only when on-demand reads are enabled.

ULS reserves 1,536 MiB of available RAM and a default margin of 1,024 MiB per GPU (minimum estimate of 768 MiB per device), then leaves 25% of the remaining cache budget for runtime variation. Previews of a loaded model reuse the pre-load memory reading. Missing context or cache metadata limits Auto to at most 4,096 tokens.

The launch API accepts `contextSize` of `0` (Auto) or 512–1,048,576 in global settings and Custom overrides. `POST /api/llm/preview` returns `effective.contextPlan` with the requested, native, automatic and planned lengths, memory estimates in bytes and warnings. After loading, `GET /api/llm/status` reports the backend's per-slot length in `settings.contextSize` when available.

</details>

### Max response tokens

In **Settings → Text generation → Max response tokens**, choose how many tokens the model can generate for **thinking and the final answer combined**. Select **Save and apply** to use the setting on the next message. Changing this limit does not reload the model.

- **Unlimited** (default) lets the model finish naturally within the remaining context. Generation ends at the model's end token, a stop sequence, **Stop**, or the end of the window.
- **1K, 2K, 4K, 8K, 16K, 32K, 64K, 128K and 256K** set a maximum. Each K is 1,024 tokens. The model may finish earlier.
- **Custom** accepts a positive whole number of tokens. If fewer tokens fit, the remaining space determines how far the model can go.

**Context size** still defaults to **Auto**. llama.cpp counts the full input, including system instructions, history, the current message, template tokens, documents, images and web results. In a 262,144-token window with 204,800 input tokens, Unlimited and 128K both leave room for up to 57,344 generated tokens. The 16K preset allows up to 16,384.

If the input fills or exceeds the window, ULS shows an error and keeps the chat intact. If the window fills during generation, ULS saves the partial reply and marks the context as full. It does not discard earlier turns to continue generating. Start a new chat, shorten the input or increase **Context size**. If you hit only the response limit, you can increase it or ask the model to continue while space remains.

Existing Auto response settings migrate to Unlimited. Saved manual limits become the matching preset or Custom. For the studio endpoint `POST /api/llm/chat`, omit `max_tokens` for Unlimited or send a positive integer as `max_tokens` or `maxTokens`. Both streaming and single JSON responses use the same limit.

### Reasoning in chat

Use **Think** beside the message box to set the effort for the next message. ULS remembers the choice per model on this device. The loaded chat template determines the options. Qwen4 offers **Off**, **Low**, **High** and **XHigh**. Other templates may offer **Off** and **On**, or hide the control entirely.

**Model properties → Advanced → Reasoning budget** defaults to **Unlimited** in every launch mode. To limit the tokens a model spends thinking, select **Token limit**, enter a positive whole number and **Save**. The change applies to the next message without a reload. **Off** skips thinking.

The reasoning budget limits only thinking. Even with Unlimited reasoning, thinking uses part of the [response limit](#max-response-tokens) and the remaining context. If the model runs out of room before it answers, reduce the effort or set a smaller thinking budget.

### Optimize a text model

Select **Model properties → Optimize → Run tests** to compare the current profile with up to five alternatives. Finish active downloads and generation first. Keep other workloads steady for a few minutes. If the model is loaded, ULS pauses chat and restores the previous launch settings after the test or cancellation.

The optimizer uses a built-in prompt and holds the backend and context size constant. It varies CPU threads, batch sizes, GPU placement and KV cache precision. Expand a row to inspect settings and sampled peak memory use. A dash means GPU readings were unavailable.

**Review settings** copies the recommendation, including its tested context size, to a Custom draft. Choose **Save** or **Save & load** to apply it. Cancelling preserves the previous recommendation and profile.

<details>
<summary>How the optimizer picks a configuration</summary>

Each launch includes a warm-up and two timed samples with prompt reuse disabled. ULS measures processing and generation in tokens per second and ranks configurations by median inference time, excluding startup and warm-up. It repeats the best alternative and the baseline on fresh launches. A working baseline is retained unless the alternative saves at least 3% both overall and on the repeat. Failed, incomplete or cached samples and runs with less than 256 MiB of observed memory headroom are excluded.

The short test measures speed. Check quality and memory again with your own prompts, especially after lowering KV cache precision or increasing the context size.

</details>

## Qwen4 on a GTX 1080 Max-Q

For Qwen4 models with the `qwen4exp` architecture, keep the GGUF parts together on a local SSD. With memory mapping enabled, llama.cpp can read the large Engram embedding table on demand. The remaining weights, attention cache and working buffers still need RAM and VRAM.

**Start with 32K for text chat on a similar laptop.** Free RAM dipped below 300 MiB in both the 32K and 64K runs. Try 8K or 16K if other apps need room. Auto suggested 128K based on available memory. The full 128K test remains incomplete.

### Reference profile

We tested AtomicChat `Qwen4-35B-A3B-Uncensored-AD-IQ2_XS` (two GGUF files, 22.57 GiB) on Windows 10 Pro, an Intel Core i7-7700HQ, 16 GiB RAM, a GTX 1080 Max-Q with 8 GiB VRAM and a Samsung 980 SSD. The test used [ULS 03d1a46](https://github.com/nazar322/Uncensored-Local-Studio/commit/03d1a46958c5efad56ddef2bc2a741165f24747e) and llama.cpp `b13415` with CUDA.

Choose **Text only** when adding the model. Then open **Models → Text → ⋯ → Model properties → Custom**.

| Where | Setting | Value |
| --- | --- | --- |
| Performance | Backend / GPU layers | CUDA / `-1` (Auto) |
| Performance | Context size / CPU threads | 32K (64K for the second run) / 6 |
| Performance | Batch size / Micro batch size | 512 / 512 |
| Performance | Key cache / Value cache | Q8_0 / Q8_0 |
| Performance | Flash attention / Prompt cache | On / On |
| Advanced | Memory mapping / Lock memory | On / Off |
| Advanced | Engram loading | On demand from disk |
| Advanced | Additional llama.cpp arguments | Leave empty |
| Advanced | Reasoning budget | Unlimited |
| Chat | Think | Off for the benchmark |

`IQ2_XS` describes the model weights. `Q8_0` here applies to the key and value caches. For the standard Unsloth `Qwen4-35B-A3B-UD-IQ2_XS` build, use the profile as a starting point and check the estimate again. We have no performance measurements for that build or its optional vision projector.

### Long-context results

| Window | Input tokens | Prompt (tok/s) | First token | Generation (tok/s) | KV + index | Peak VRAM | Min. free RAM |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 32K | 32,257 | 221.62 | 2m 26s | 14.10 | 425 MiB | 6,677 MiB | 293 MiB |
| 64K | 65,024 | 169.93 | 6m 23s | 11.35 | 850 MiB | 7,304 MiB | 224 MiB |

Both runs retrieved all three codes placed near the start, middle and end of a synthetic log. **128K** allocated a 1,700 MiB cache and passed a short check. The long request was stopped after 50,189 of 130,559 input tokens, before generation began.

<details>
<summary>Test method and limits</summary>

For each window, we launched a fresh `llama-server` with ULS settings and one slot, then sent a short control request followed by a long request. We sent requests directly to the server with prompt reuse disabled, reasoning off, temperature zero, seed 63 and a 96-token reply limit. The table shows one completed long request per size. Each reply used 63 tokens.

Time to first token starts at request submission and excludes model loading. RAM and VRAM figures are sampled across the system. Recurrent state used about 63 MiB in addition to the reported cache. These results describe retrieval from an almost full window. Short conversations, reasoning tasks and image input can behave differently.

</details>

## Supported models

ULS keeps one text or image model active at a time to limit memory use. Unload the current model before switching to another.

| Workspace | Engine and files | Model folder |
| --- | --- | --- |
| Chat | [llama.cpp](https://github.com/ggml-org/llama.cpp) · [single or split GGUF](#single-and-split-gguf-files), optional vision projector | `app/llm-models/` |
| Images | [stable-diffusion.cpp](https://github.com/leejet/stable-diffusion.cpp) · SD 1.5 and SDXL checkpoints (`.safetensors` or `.ckpt`), Qwen Image 2.1, limited support for complete single-file GGUF checkpoints | `app/models/` |
| Transcribe | [whisper.cpp](https://github.com/ggml-org/whisper.cpp) · Whisper GGML `.bin` files | `app/speech-models/` |
| Voice | Kokoro · manifests and assets installed through the model manager | `app/tts-models/` |

Use **Models → Image** for image checkpoints. SD 1.5 is a good starting point on machines with limited RAM or VRAM. SDXL generally needs more memory. On compatible hardware, setup also supports OpenVINO image model folders in `app/openvino-models/` and Core ML on Apple Silicon.

**Qwen Image 2.1** supports generation and photo editing on Windows x64 and Linux x86-64 (CPU, Vulkan or CUDA) and on Apple Silicon with macOS 26+. Choose Vulkan for AMD on Linux. The library downloads five files (about 11.6 GB) and keeps the four companion files in `app/models/components/`. The [Omni v0.2 weights](https://huggingface.co/chatrlabs/Qwen-Image-2.1-Uncensored-Omni-Quantized) are for non-commercial use under the Qwen Research License.

The memory warning compares the combined weight files with the free memory on the selected GPU. It is an estimate. The engine can keep some weights in system RAM. If generation is slow or runs out of memory, try a smaller resolution. To repair an incomplete download, choose the same library entry again. ULS skips components already on disk.

Other image models need a complete checkpoint. Multi-component workflows such as Flux, HiDream, Hunyuan, Wan, other Qwen Image versions and Z-Image are unsupported. LoRAs, ControlNet, VAEs, text encoders and diffusion-only weights cannot be loaded as standalone checkpoints.

<details>
<summary>Example image models in the library</summary>

| Library entry | Filename or repository | Type | Approx. size | Use case |
| :--- | :--- | :--- | :--- | :--- |
| Juggernaut XL v9 Lightning | `Juggernaut_RunDiffusionPhoto2_Lightning_4Steps.safetensors` | SDXL | 7.1 GB | Photorealistic images in 4–8 steps. |
| DreamShaper XL Lightning | `DreamShaperXL_Lightning.safetensors` | SDXL | 6.9 GB | General SDXL images, fantasy, renders, and illustration. |
| DreamShaper 8 | `DreamShaper_8_pruned.safetensors` | SD 1.5 | 2.1 GB | Faster, lower-memory image generation. |
| CyberRealistic V8 | `CyberRealistic_V8_FP16.safetensors` | SD 1.5 | 2.1 GB | Realistic images on lower-memory systems. |
| ReV Animated v1.2.2 | `rev-animated-v1-2-2.safetensors` | SD 1.5 | 5.5 GB | Stylized images and anime. |
| LCM DreamShaper v7 FP16 | `OpenVINO/LCM_Dreamshaper_v7-fp16-ov` | OpenVINO | 2.0 GB | Intel Core Ultra NPU test model. |

</details>

## Hardware and acceleration

Setup selects backends according to the platform and detected hardware. For text models, check **Model properties → Custom → Performance → Backend** to see the installed options.

| Platform | Text generation | Image generation |
| --- | --- | --- |
| Windows x64 | CUDA 12.4, HIP, SYCL, Vulkan, CPU | CUDA 12.8, Vulkan, CPU, optional OpenVINO |
| Linux x86-64 | CUDA 12.8, ROCm, SYCL, Vulkan, CPU | CUDA, ROCm, Vulkan, CPU, optional OpenVINO |
| macOS on Apple Silicon | Metal, CPU | Metal, CPU, optional Core ML |

On Linux, prebuilt image backends require `glibc 2.38+`, `GLIBCXX_3.4.32+` and `libgomp.so.1`. Vulkan also needs `libvulkan.so.1` and a working GPU driver. Setup reports missing dependencies.

- **NVIDIA** — follow the CUDA prompt during Linux image backend setup.
- **AMD** — run `./linux.sh --max-perf` on first setup to request the ROCm image backend.
- **Intel Core Ultra** — run `./linux.sh --setup-openvino` for the image NPU runtime. This requires the Intel Linux NPU driver, kernel 6.6+, `/dev/accel/accel0` and Python 3 with `venv`.

## Updating an existing installation

Stop the studio before updating. For a Git checkout, run `git pull --ff-only` from the project folder. The launchers check the installed llama.cpp version against the pinned release. If an update changes the web interface, rerun setup to rebuild `app/dist/` before restarting the launcher.

| Platform | Setup command from the project folder |
| --- | --- |
| Windows (PowerShell) | `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\setup\setup.ps1` |
| Linux or macOS | `bash scripts/setup/setup.sh` |

### Image engine updates and rollback

The launcher checks installed CPU, Vulkan and CUDA engines on Windows, CPU and Vulkan on Linux, and Metal on macOS 26+. Run Linux setup to update CUDA. Each update starts the candidate server with diagnostic flags and checks the selected backend before switching folders. The previous version stays in a sibling folder ending in `.previous`. Set `ULS_SKIP_IMAGE_UPDATE=1` before starting ULS to skip automatic image engine updates.

To restore an engine, close ULS and run the command from the project folder. Substitute `cpu`, `vulkan` or `cuda` as needed on Windows or Linux.

| Platform | Restore the previous image engine |
| --- | --- |
| Windows (PowerShell) | `./app/tools/node-win/node.exe scripts/server/image-engine.cjs rollback cuda` |
| Linux | `./app/tools/node-linux/bin/node scripts/server/image-engine.cjs rollback vulkan` |
| macOS | `./app/tools/node-mac/bin/node scripts/server/image-engine.cjs rollback metal` |

Rollback pauses automatic updates for that engine. Run setup again to update it manually. Older engines can still load compatible SD checkpoints. Qwen Image 2.1 requires the new release.

### Local files

Keep the [model folders](#supported-models) and the user data you need when moving installations. Files linked in place stay at their original paths.

| Path | Contents |
| --- | --- |
| `app/chat-history/` | Saved conversations |
| `app/config/llm-model-settings.json` | Per-model profiles and last working settings |
| `app/config/llm-profile-defaults.json` | Models that inherited global settings at upgrade |
| `app/config/llm-benchmarks.json` | Local optimization results |
| `app/outputs/` and `app/tts-outputs/` | Generated images, metadata and voice output |
| `app/frontend/` and `app/dist/` | React source and the built web interface |
| `app/tools/`, `app/backend/`, `app/llm-backend/`, `app/speech-backend/`, `app/tts-runtime/` | Portable tools, engines and runtimes |
| `scripts/` | Setup, server, workers, configuration, build and reset scripts |

## Troubleshooting

<details>
<summary>A text model fails to load or runs out of memory</summary>

Check that all numbered parts are present in the same folder. Inspect the terminal and **Model properties → Preview launch command**. For Qwen4, check that the preview shows **Engram on demand**. Try a smaller context, automatic GPU layers and text-only input. If an earlier profile worked, choose **Restore last working settings** and save.

</details>

<details>
<summary>The interface still looks old after updating</summary>

The launcher serves `app/dist/`. Follow the [update instructions](#updating-an-existing-installation), restart the launcher and refresh the browser tab at the address printed in the terminal.

</details>

<details>
<summary>Windows reports a missing DLL or an illegal instruction</summary>

- `3221225781` (`0xC0000135`) indicates a missing DLL. Rerun [Windows setup](scripts/setup/setup.ps1) to restore runtime files. If needed, install the [Microsoft Visual C++ Redistributable for x64](https://aka.ms/vc14/vc_redist.x64.exe) or update your NVIDIA driver.
- `3221225501` (`0xC000001D`) indicates an illegal CPU instruction. For older image backends, rerun setup to replace machine-specific binaries with builds that detect CPU features at runtime.

</details>

<details>
<summary>Linux sees the NVIDIA GPU but CUDA is missing from text model settings</summary>

On Linux x86-64, setup and `./linux.sh` check the llama.cpp CUDA plugin. If it cannot find the CUDA 12 runtime or cuBLAS libraries, the launcher downloads the [matching runtime archive](https://github.com/ggml-org/llama.cpp/releases/tag/b13415) (about 594 MB for `b13415`) into the portable backend. The NVIDIA driver stays unchanged.

If `nvidia-smi` lists the GPUs, run the repair and check device discovery from the project root.

```bash
bash scripts/setup/ensure-llama-cuda.sh
cuda="$PWD/app/llm-backend/linux/cuda"
LD_LIBRARY_PATH="$cuda${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" "$cuda/llama-server" --list-devices
```

Restart the studio once the expected CUDA devices appear. If the list is still empty, use `LD_LIBRARY_PATH="$cuda${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" ldd "$cuda/libggml-cuda.so"` to check for unresolved dependencies.

</details>

<details>
<summary>Linux reports a missing library or uses the wrong GPU</summary>

For `GLIBC_2.38 not found`, check the [Linux prerequisites](#hardware-and-acceleration). On a dual-GPU system, check the indices in `vulkaninfo --summary` and set the image device explicitly, for example `SD_VULKAN_DEVICE=vulkan1 ./linux.sh`. If ROCm fails to initialize, check the host driver and try Vulkan.

</details>

<details>
<summary>Can I open the studio from another device?</summary>

The UI binds to `127.0.0.1` by default and has no login. Setting `UAIS_HOST=0.0.0.0` allows anyone who can reach the port to use the studio, including the [API server controls](#api-keys-and-network-access). Restrict access to trusted clients.

</details>

<details>
<summary>Setup or generation keeps failing</summary>

Read the first error in the launch terminal. Check memory, drivers and libraries before resetting the installation. If the installation is damaged, stop the studio, back up your data and run [reset.ps1](scripts/reset/reset.ps1) on Windows or [reset.sh](scripts/reset/reset.sh) on Linux or macOS. Reset removes portable tools, backends, frontend dependencies and build output. It preserves the model and output folders. Run the launcher again to reinstall dependencies.

</details>

## Building from source

The launchers build the web interface during setup. To build the **image backend** locally on Linux or macOS, run the [stable-diffusion.cpp build helper](scripts/build/build_from_source.sh) from the project folder.

```sh
bash scripts/build/build_from_source.sh
```

The helper replaces local changes in its build directory when it checks out a pinned revision in `app/tools/build-sd/` and copies the binaries into `app/backend/`. It requires Git, CMake, a build tool and a C++17 compiler. The Linux script builds CPU, attempts Vulkan and then builds CUDA. Install the Vulkan SDK and `glslc` for Vulkan, and the CUDA toolkit with `nvcc` for the CUDA step. On Apple Silicon it builds Metal using the Xcode Command Line Tools.

## Screenshots

<p align="center">
  <img src="docs/screenshots/chat.jpg" alt="Offline chat with a local LLM" width="900" />
  <br />
  <sub><strong>Chat</strong> with a local language model</sub>
</p>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/images.jpg" alt="Image generation with Stable Diffusion" />
      <br /><sub><strong>Images</strong> · Stable Diffusion generation and gallery</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/transcribe.jpg" alt="Speech to text with Whisper" />
      <br /><sub><strong>Transcribe</strong> · speech to text with Whisper</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/voice.jpg" alt="Text to speech with Kokoro" />
      <br /><sub><strong>Voice</strong> · natural text to speech with Kokoro</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/models.jpg" alt="Built-in model manager" />
      <br /><sub><strong>Models</strong> · browse and download models</sub>
    </td>
  </tr>
</table>

The [original setup video](https://youtu.be/yeFvP3SWMak) covers the upstream project. The screenshots and video may differ from this fork's current controls.

## License

ULS is distributed under the [MIT license](LICENSE). Copyright © 2026 Tech Jarves. Third-party engines, libraries and model weights have their own licenses.
