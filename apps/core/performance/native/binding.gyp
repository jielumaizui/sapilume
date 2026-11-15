{
  "targets": [
    {
      "target_name": "resident_reader",
      "sources": [
        "resident-reader.cc"
      ],
      "defines": [
        "NAPI_VERSION=8"
      ],
      "cflags_cc": [
        "-std=c++20"
      ],
      "xcode_settings": {
        "CLANG_CXX_LANGUAGE_STANDARD": "c++20"
      },
      "conditions": [
        [
          "OS=='mac'",
          {
            "xcode_settings": {
              "OTHER_LDFLAGS": [
                "-Wl,-reproducible"
              ]
            },
            "libraries": [
              "-lproc"
            ]
          }
        ],
        [
          "OS=='win'",
          {
            "libraries": [
              "psapi.lib"
            ],
            "msvs_settings": {
              "VCCLCompilerTool": {
                "AdditionalOptions": [
                  "/std:c++20"
                ]
              }
            }
          }
        ]
      ]
    }
  ]
}
