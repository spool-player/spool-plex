// SPDX-License-Identifier: MPL-2.0
import QtQuick
import QtTest
import "../ui"
import "../logic/provider.mjs" as Plex

TestCase {
    id: testCase
    name: "PlexLogin"
    width: 1280
    height: 720
    visible: true
    when: windowShown

    readonly property string home: "https://home.test"
    readonly property string remote: "https://remote.test"
    readonly property string relay: "https://relay.test"
    readonly property string plain: "http://plain.test"
    property int questions
    property int plainRequests
    property string answers
    property bool complete
    property var saved
    property var source
    property var host

    function response(value) {
        return Promise.resolve({
                                   status: 200,
                                   body: JSON.stringify(value)
                               })
    }

    function http(url) {
        const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0]
        if (path === "/api/v2/user")
            return response({
                                id: 1,
                                title: "Fixture"
                            })
        if (path === "/api/v2/resources")
            return response([
                                {
                                    name: "Fixture",
                                    provides: "server",
                                    clientIdentifier: "machine",
                                    accessToken: "fixture",
                                    owned: true,
                                    connections: [
                                        {
                                            uri: home,
                                            local: true
                                        },
                                        {
                                            uri: plain,
                                            local: true
                                        },
                                        {
                                            uri: remote
                                        },
                                        {
                                            uri: "http://second.test"
                                        },
                                        {
                                            uri: relay,
                                            relay: true
                                        }
                                    ]
                                }
                            ])
        if (url.startsWith("http://"))
            ++plainRequests
        if (url === answers + "/")
            return response({
                                MediaContainer: {
                                    machineIdentifier: "machine"
                                }
                            })
        return Promise.reject("network_error")
    }

    QtObject {
        id: context
        property string moduleId: "spool.plex"
        property var arguments: ({
                                     setupContext: {
                                         accountId: "existing",
                                         purpose: "addServer"
                                     }
                                 })
        function request(operation, args) {
            return Promise.resolve().then(() => source[operation](args || {}, host)).catch(error => {
                throw error.message || error
            })
        }
        function allowOrigin(uri) {
            if (uri.startsWith("https://"))
                return Promise.resolve({
                                           origin: uri
                                       })
            ++questions
            return answers === plain ? Promise.resolve({
                                                           origin: uri
                                                       }) : Promise.reject("origin_denied")
        }
        function complete(account) {
            testCase.complete = true
        }
    }

    Component {
        id: login
        Login {
            provider: context
        }
    }

    function test_connect_data() {
        return [
                    {
                        tag: "home",
                        answer: home
                    },
                    {
                        tag: "away",
                        answer: remote
                    },
                    {
                        tag: "relay",
                        answer: relay
                    },
                    {
                        tag: "fallback",
                        answer: plain
                    },
                    {
                        tag: "decline",
                        answer: ""
                    }
                ]
    }

    function test_connect(data) {
        questions = 0
        plainRequests = 0
        answers = data.answer
        complete = false
        saved = null
        host = {
            device: {
                id: "fixture",
                name: "Fixture",
                app: "Spool",
                version: "1",
                platform: "test"
            },
            delay: () => new Promise(() => {}),
            http: http,
            emit: (event, value) => {
                if (event === "configuration")
                    saved = value
            }
        }
        source = Plex.createSource({
                                       setupAccount: {
                                           linkedAccountToken: "fixture"
                                       }
                                   }, host)
        const view = createTemporaryObject(login, testCase, {
                                               width: width,
                                               height: height
                                           })
        verify(view)
        tryVerify(() => view.servers.length > 0)
        tryVerify(() => complete || view.error.length > 0)
        compare(complete, !!answers)
        compare(questions, answers.startsWith("https://") ? 0 : 1)
        compare(plainRequests, answers === plain ? 1 : 0)
        if (complete) {
            verify(saved.server === answers)
            for (const address of [home, remote, relay])
                verify(saved.connections.some(connection => connection.uri === address))
        }
    }
}
