// These launchers are CPU-only, even when their parent has a claimed GPU.
// Windows Torch treats an empty visibility value as unrestricted.
export const cpuEnvironment = {
  CUDA_VISIBLE_DEVICES: process.platform === 'win32' ? '-1' : '',
  DINKSTER_ACCELERATOR: 'cpu',
}
