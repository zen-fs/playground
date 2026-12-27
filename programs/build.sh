#!/bin/bash
# Build programs for the WebAssembly Linux Interface out of their unchanged sources.
# usage: build.sh <directory> <program>...
# Everything goes into the directory, including `<program>.wasm`. This needs gcc, make, git and the Linux headers.
set -euo pipefail

source_directory=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1"
cd "$1"
shift
root=$PWD

sdk=wasi-sdk-35.0-x86_64-linux
musl_commit=243ec00c3ffb910375db487d7eb24ea76d1e2c9f
coreutils=coreutils-9.13
bash=bash-5.3
bash_patches=20

# download <url> <sha256>
download() {
	local file=${1##*/}
	[ -f "$file" ] || { curl -fsSL --retry 3 "$1" -o "$file.unfinished" && mv "$file.unfinished" "$file"; }
	echo "$2  $file" | sha256sum --check --quiet
}

# Any clang since 23 can do this, this one just comes with a runtime library
build_toolchain() {
	[ -e toolchain ] && return
	download "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-35/$sdk.tar.gz" 92848e3c1e3ba924d88489232ab916af7e7ff143ae9dd5f0e437ee0ba4e88d72
	rm -rf "$sdk"
	tar xf "$sdk.tar.gz"
	local runtime=("$root/$sdk"/lib/clang/*/lib)
	ln -s wasm32-unknown-wasip1-threads "${runtime[0]}/wasm32-unknown-linux-muslwali"

	# The headers of the kernel, without the ones of the host's C library
	mkdir -p headers
	ln -sfn /usr/include/linux headers/linux
	ln -sfn /usr/include/asm-generic headers/asm-generic
	if [ -d /usr/include/asm ]; then ln -sfn /usr/include/asm headers/asm; else ln -sfn "/usr/include/$(gcc -print-multiarch)/asm" headers/asm; fi

	cat > cc <<-END
		#!/bin/sh
		link="-L$root/sysroot/lib -Wl,--shared-memory,--export-memory,--max-memory=2147483648,-z,stack-size=1048576"
		for argument; do
			shift
			case "\$argument" in
				-c|-E|-S|-fsyntax-only) link= ;;
				-Wl,--start-group|-Wl,--end-group) continue ;;
			esac
			set -- "\$@" "\$argument"
		done
		exec "$root/$sdk/bin/clang" --no-default-config --target=wasm32-unknown-linux-muslwali --sysroot="$root/sysroot" -pthread -matomics -mbulk-memory -idirafter "$root/headers" \$link "\$@"
	END
	chmod +x cc
	ln -s "$sdk/bin" toolchain
}

build_musl() {
	cmp -s "$source_directory/musl.patch" sysroot/musl.patch && return
	rm -rf musl sysroot
	git init -q musl
	git -C musl fetch -q --depth 1 https://github.com/arjunr2/wali-musl.git "$musl_commit"
	git -C musl checkout -q FETCH_HEAD
	git -C musl apply "$source_directory/musl.patch"

	cat > musl/config.mak <<-END
		ARCH = wasm32
		CC = $root/toolchain/clang --no-default-config
		AR = $root/toolchain/llvm-ar
		RANLIB = $root/toolchain/llvm-ranlib
		SHARED_LIBS =
		CPPFLAGS = -D__wali_printscan_enable_long_double
		prefix = $root/sysroot
		bindir = $root/sysroot/bin
	END
	make -C musl -j"$(nproc)" install

	# Where clang looks for them
	mkdir -p sysroot/lib/wasm32-linux-muslwali
	cp sysroot/lib/*.o sysroot/lib/wasm32-linux-muslwali
	cp "$source_directory/musl.patch" sysroot
}

# configure <source> [argument]...: in a build directory of its own, which this leaves as the working directory
configure() {
	local source=$1
	shift
	rm -rf "$source/build"
	mkdir "$source/build"
	cd "$source/build"
	../configure --host=wasm32-unknown-linux-musl --disable-nls CC="$root/cc" AR="$root/toolchain/llvm-ar" RANLIB="$root/toolchain/llvm-ranlib" "$@"
}

# Leaves the names of the programs in it in `coreutils.links`
build_coreutils() {
	download "https://ftp.gnu.org/gnu/coreutils/$coreutils.tar.xz" 10eecd69e248a3c78c8103acbedb28eaa40e8d411f0f2bc779ba1c016daa78f9
	rm -rf "$coreutils"
	tar xf "$coreutils.tar.xz"
	(
		configure "$coreutils" CFLAGS='-O2 -Wno-format' --enable-single-binary=symlinks --without-selinux --disable-libcap --without-openssl \
			--enable-no-install-program=stdbuf
		make -j"$(nproc)" MAKEINFO=true man1_MANS=
	)
	cp "$coreutils/build/src/coreutils" coreutils.wasm
	grep -oE '"[^"]+"' "$coreutils/build/src/coreutils.h" | tr -d '"' | grep -vx coreutils > coreutils.links
}

# The variables are what configure would find out by running programs
build_bash() {
	download "https://ftp.gnu.org/gnu/bash/$bash.tar.gz" 0d5cd86965f869a26cf64f4b71be7b96f90a3ba8b3d74e27e8e9d9d5550f31ba
	local patches=$bash-patches-$bash_patches
	if [ ! -f "$patches" ]; then
		for number in $(seq -f %03g "$bash_patches"); do
			curl -fsSL --retry 3 "https://ftp.gnu.org/gnu/bash/$bash-patches/${bash/-5./5}-$number"
		done > "$patches.unfinished"
		mv "$patches.unfinished" "$patches"
	fi
	echo "67aa3c11559c91dde818a8466a6a0b312de5f42b0c3f6b90cdd61ec4b7c8fd4d  $patches" | sha256sum --check --quiet

	rm -rf "$bash"
	tar xf "$bash.tar.gz"
	patch --silent --directory "$bash" --strip 0 < "$patches"
	(
		export bash_cv_dev_fd=standard bash_cv_dev_stdin=present bash_cv_func_snprintf=yes bash_cv_func_vsnprintf=yes bash_cv_getcwd_malloc=yes \
			bash_cv_job_control_missing=present bash_cv_printf_a_format=yes bash_cv_sys_named_pipes=present bash_cv_unusable_rtsigs=no
		configure "$bash" CFLAGS='-O2 -std=gnu17' CC_FOR_BUILD='gcc -std=gnu17' --without-bash-malloc
		make -j"$(nproc)"
	)
	cp "$bash/build/bash" bash.wasm
}

build_toolchain
build_musl
for program; do "build_$program"; done
