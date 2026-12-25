# GOD-X Studio

Studio is the entry workspace. Open Chat for the existing cloud conversation and voice controls. Use Ctrl or Command + K to find a tool. Open a local model for a single text task. Outputs never run commands or grant permissions. In Preview, try a generated warehouse counting problem. Its answer comes from geometry, with no AI accuracy implied.

## Set up inference on the Express host

The Amplify static site alone cannot serve these requests. Serve the same-origin /api routes through the GOD-X Express backend. Existing Firebase verification, PostgreSQL security policy and audit tables, production KMS and server rate limits are required. Run from the repository root using Node 22 and the existing frozen dependency installation. Never put weights in the Vite static directory.

### Ollama

Install [Ollama](https://ollama.com/download) and start its local service on the server host. Pull only selected models. Run each command separately. The full Qwen 3.8 model is a large download. Verify available storage and memory first.

    npm run models:pull -- qwen3.8:27b
    npm run models:pull -- qwen3:0.6b
    npm run models:pull -- smollm2:135m

The CPU guard uses a conservative 20 GiB system RAM floor for the 27B tag. It does not guarantee sufficient memory. A dedicated high-memory GPU host can supply --dedicated-gpu after verifying VRAM. See the [Qwen 3.8 listing](https://ollama.com/library/qwen3.8). No remote Ollama host, arbitrary tags or automatic cloud fallback are accepted.

### Small CPU models without Ollama

Use Python 3.11 or newer in a dedicated virtual environment. The Linux test used Python 3.12 and llama-cpp-python 0.3.38. For installation options see the [package documentation](https://github.com/abetlen/llama-cpp-python). Set GODX_MODEL_PYTHON to the absolute Python interpreter path for the server process. Example for Linux:

    python3 -m venv ~/.godx/venv
    export GODX_MODEL_PYTHON="$HOME/.godx/venv/bin/python"
    "$GODX_MODEL_PYTHON" -m pip install llama-cpp-python==0.3.38 --extra-index-url https://abetlen.github.io/llama-cpp-python/whl/cpu
    "$GODX_MODEL_PYTHON" workers/local_models.py --install
    npm run models:check

On Windows, use the venv's Scripts/python.exe and set GODX_MODEL_PYTHON in the server environment. The installer downloads about 785 MB to ~/.godx/weights or GODX_MODEL_DIR and validates pinned SHA-256 digests. Review [Qwen](https://huggingface.co/Qwen/Qwen3-0.6B-GGUF) and [SmolLM2](https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF) terms before use. Network and hardware costs may apply.

## Verification and limits

The standalone check sends three fixed prompts locally per detected model and prints responses. It never executes generated code. The authenticated UI uses POST /api/studio/models and /api/studio/run. Sign in and refresh the model list. A detected runtime indicates inventory only. A completed generation shows measured output tokens and elapsed time. A missing endpoint must not be interpreted as missing credentials.

One job at a time per Express process, 12 requests per minute per authenticated user, 3,000 input bytes and 256 generated tokens, 90-second timeout. The Python adapter loads and verifies weights each time, trading speed for isolation. No conversation persistence in Studio. The existing Gemini chat is separate. Cancellation requests terminate the local child or abort the Ollama HTTP call. The worker has no tools. The production operator must restrict OS access to the runtime and keep Ollama private. Neither these limits nor the smoke checks demonstrate distributed scheduling or model training.

Local CPU observations on 25 December 2026 were as follows.

| Prompt | Qwen 3 0.6B | SmolLM2 135M |
|---|---|---|
| Capital of France, one word | Paris | Correct, extra words |
| 17 times 23, number only | 391 with extra working | Incorrect, 842 |
| Python double(n), code only | Correct by inspection, markdown fence | Correct by inspection, extra explanation |

These are small smoke checks, not a comparative benchmark. Qwen 3.8 was not downloaded or evaluated on this low-memory host. The Ollama request shape was tested with a fixture. A real Firebase session and production deployment remain separate checks. No model was fine-tuned. Roll back by reverting the Studio commit and disabling the optional worker.
