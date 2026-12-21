# Source me: points every proxy variable at the local sink so nothing can leave the machine.
export SINK_PORT=${SINK_PORT:-18099}
export HTTP_PROXY=http://127.0.0.1:$SINK_PORT HTTPS_PROXY=http://127.0.0.1:$SINK_PORT ALL_PROXY=http://127.0.0.1:$SINK_PORT
export http_proxy=$HTTP_PROXY https_proxy=$HTTPS_PROXY all_proxy=$ALL_PROXY
unset NO_PROXY no_proxy
export NODE=${NODE:-/Users/hchen/.nvm/versions/node/v26.13.1/bin/node}
