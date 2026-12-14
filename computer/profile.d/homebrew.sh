# Login shells (including Terminal) get PATH from /etc/profile. Restore the image and shared tool
# directories in the same order as the Dockerfile, after system commands.
for bin_dir in /opt/nadi/image-tools/npm/node_modules/.bin /opt/nadi/image-tools/python/bin \
    /home/nadi/.local/share/nadi-packages/bin /home/nadi/.local/share/nadi-packages/uv-bin \
    /home/linuxbrew/.linuxbrew/bin /home/linuxbrew/.linuxbrew/sbin /home/nadi/.local/bin; do
    case ":$PATH:" in
        *:"$bin_dir":*) ;;
        *) PATH="$PATH:$bin_dir" ;;
    esac
done
unset bin_dir
export PATH
