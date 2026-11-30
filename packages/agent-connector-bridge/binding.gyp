{
  "targets": [
    {
      "target_name": "secure_files",
      "sources": [
        "native/secure_files.cc",
        "native/secure_files_directory_scan.cc",
        "native/secure_files_posix_base.cc",
        "native/secure_files_posix_owner.cc",
        "native/secure_files_macos_credentials.cc",
        "native/secure_files_macos_protected_file.cc",
        "native/secure_files_windows_security.cc",
        "native/secure_files_windows_token.cc",
        "native/secure_files_windows_owner.cc",
        "native/secure_files_windows_storage.cc",
        "native/secure_files_windows_owner_entries.cc",
        "native/secure_files_windows_basic.cc",
        "native/secure_files_windows_desktop.cc",
        "native/secure_files_windows_credentials.cc",
        "native/secure_files_windows_task_commands.cc",
        "native/secure_files_windows_process.cc",
        "native/secure_files_windows_office_support.cc",
        "native/secure_files_windows_office_sandbox.cc"
      ],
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
          "AdditionalDependencies": ["advapi32.lib", "ole32.lib", "oleaut32.lib", "secur32.lib", "taskschd.lib", "userenv.lib"]
        }
      },
      "conditions": [
        ["OS=='mac'", {
          "xcode_settings": {
            "OTHER_LDFLAGS": ["-Wl,-reproducible"]
          },
          "link_settings": {
            "libraries": ["-framework Security"]
          }
        }],
        ["OS=='win'", {
          "defines": ["_WIN32_WINNT=0x0A00", "WINVER=0x0A00"]
        }]
      ]
    },
    {
      "target_name": "windows_office_sandbox_launcher",
      "type": "none",
      "conditions": [
        ["OS=='win'", {
          "type": "executable",
          "sources": ["native/windows_office_sandbox_launcher.cc"],
          "defines": ["_WIN32_WINNT=0x0A00", "WINVER=0x0A00"],
          "msvs_settings": {
            "VCCLCompilerTool": { "AdditionalOptions": ["/std:c++20"] },
            "VCLinkerTool": { "AdditionalDependencies": ["OneCoreUAP.lib", "userenv.lib"] }
          }
        }]
      ]
    }
  ]
}
