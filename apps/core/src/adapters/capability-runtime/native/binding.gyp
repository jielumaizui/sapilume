{
  "targets": [{
    "target_name": "capability_exit",
    "sources": ["exit-success.cc"],
    "defines": ["NAPI_VERSION=8"],
    "cflags_cc": ["-std=c++20"],
    "xcode_settings": {"CLANG_CXX_LANGUAGE_STANDARD": "c++20", "OTHER_LDFLAGS": ["-Wl,-reproducible"]},
    "msvs_settings": {"VCCLCompilerTool": {"AdditionalOptions": ["/std:c++20"]}}
  }]
}
