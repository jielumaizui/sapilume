{
  "targets": [
    {
      "target_name": "secure_files",
      "sources": ["native/secure_files.cc"],
      "defines": ["NAPI_VERSION=8"],
      "cflags_cc": ["-std=c++20"],
      "xcode_settings": {
        "CLANG_CXX_LANGUAGE_STANDARD": "c++20"
      },
      "msvs_settings": {
        "VCCLCompilerTool": {
          "AdditionalOptions": ["/std:c++20"]
        },
        "VCLinkerTool": {
          "AdditionalDependencies": ["advapi32.lib", "ole32.lib", "oleaut32.lib", "secur32.lib", "taskschd.lib"]
        }
      }
    }
  ]
}
