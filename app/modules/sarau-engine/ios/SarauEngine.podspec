# Local Expo module wrapping the Rust audio engine (engine/crates/ssa-ffi).
# SarauEngine.xcframework is built by engine/scripts/build-ios.sh (not committed).
Pod::Spec.new do |s|
  s.name           = 'SarauEngine'
  s.version        = '0.1.0'
  s.summary        = 'Sarau realtime audio engine (Rust) for Expo'
  s.description    = 'Expo module exposing the ssa-ffi C ABI of the Sarau audio engine.'
  s.license        = 'AGPL-3.0-or-later'
  s.author         = 'SelfStream'
  s.homepage       = 'https://github.com/BarretoDiego/sarau'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/BarretoDiego/sarau.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '*.swift'
  s.vendored_frameworks = 'SarauEngine.xcframework'
  # Rust std + cpal (CoreAudio) + Signalsmith Stretch (C++).
  s.frameworks = 'AVFoundation', 'AVFAudio', 'AudioToolbox', 'CoreAudio', 'Foundation'
  s.libraries = 'c++', 'iconv'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
