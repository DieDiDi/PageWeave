CLT_COMPATIBLE_SDK := /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
SDK_PATH ?= $(if $(wildcard $(CLT_COMPATIBLE_SDK)),$(CLT_COMPATIBLE_SDK),$(shell xcrun --sdk macosx --show-sdk-path))
SWIFT_FLAGS ?= --build-system native
CLT_ROOT := /Library/Developer/CommandLineTools
CLT_FRAMEWORKS := $(CLT_ROOT)/Library/Developer/Frameworks
CLT_PLUGINS := $(CLT_ROOT)/usr/lib/swift/host/plugins/testing
ifeq ($(shell xcode-select -p),$(CLT_ROOT))
SWIFT_TEST_FLAGS ?= --build-system native --disable-xctest -Xswiftc -F$(CLT_FRAMEWORKS) -Xswiftc -plugin-path -Xswiftc $(CLT_PLUGINS) -Xlinker -rpath -Xlinker $(CLT_FRAMEWORKS)
endif
export SDKROOT := $(SDK_PATH)
export CLANG_MODULE_CACHE_PATH := $(CURDIR)/.build/clang-module-cache

APP_DIR := build/$(shell /usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" Info.plist)

.PHONY: build test run package package-mac notes-runtime notes-plugins html-editor document-tools clean

build: document-tools
	swift build $(SWIFT_FLAGS) --product MdAI

test: html-editor notes-plugins document-tools
	# The WebKit selection and panel tests share AppKit focus and one NotesContentController.
	swift test $(SWIFT_TEST_FLAGS) --no-parallel
	node --test Sources/NotesContentFeature/CodexPlugin/test/*.test.mjs
	cd Plugins/NotesAgent && npm test

notes-runtime:
	node scripts/build_notes_window.mjs

notes-plugins:
	npm --prefix Plugins/NotesAgent run build

html-editor:
	npm --prefix HTMLEditor run build

document-tools:
	node scripts/build_document_tools.mjs

package: notes-runtime notes-plugins html-editor document-tools
	swift build $(SWIFT_FLAGS) -c release --product MdAI
	./scripts/package_app.sh "$$(swift build $(SWIFT_FLAGS) -c release --show-bin-path)"

package-mac: package
	ditto -c -k --norsrc --keepParent $(APP_DIR)/PageWeave.app "$(APP_DIR)/PageWeave-macOS-$$(uname -m).zip"

run: package
	open $(APP_DIR)/PageWeave.app

clean:
	swift package clean
